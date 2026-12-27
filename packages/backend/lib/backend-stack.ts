import * as cdk from 'aws-cdk-lib';
import * as dotenv from 'dotenv';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { join } from 'path';

// Deploying without these succeeds but leaves features silently broken.
const REQUIRED_ENV_VARS = [
  'SES_FROM_ADDRESS', // login OTP and sports score emails
  'ANTHROPIC_API_KEY', // psychic predictions
  'PEXELS_API_KEY', // psychic pictures
  'API_SPORTS_KEY', // sports scores
] as const;

export type Stage = 'prod' | 'dev';

// The stages read separate files, so production values can't leak into dev.
const ENV_FILES: Record<Stage, string> = {
  prod: '.env',
  dev: '.env.development',
};

function requireEnv(
  stage: Stage
): Record<(typeof REQUIRED_ENV_VARS)[number], string> {
  // Dev can sign in with only a sender; other features need their own keys.
  const required =
    stage === 'dev' ? (['SES_FROM_ADDRESS'] as const) : REQUIRED_ENV_VARS;
  const missing = required.filter((name) => !process.env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(
      `Missing required deploy config: ${missing.join(', ')}. ` +
        `Set them in packages/backend/${ENV_FILES[stage]} (gitignored, so a new clone or ` +
        'git worktree does not have it) or in the environment. See README.md.'
    );
  }
  return Object.fromEntries(
    REQUIRED_ENV_VARS.map((name) => [name, process.env[name] || ''])
  ) as Record<(typeof REQUIRED_ENV_VARS)[number], string>;
}

export class BackendStack extends cdk.Stack {
  constructor(
    scope: Construct,
    id: string,
    props?: cdk.StackProps & { stage?: Stage }
  ) {
    super(scope, id, props);

    const stage = props?.stage ?? 'prod';
    dotenv.config({ path: `${__dirname}/../${ENV_FILES[stage]}` });
    const env = requireEnv(stage);

    const queue = new sqs.Queue(this, 'MyQueue', {
      visibilityTimeout: cdk.Duration.seconds(300),
    });

    // Method throttles cap total load (and cost). The WAF rule further down
    // limits each client IP, so one source can't use up the whole allowance.
    const api = new cdk.aws_apigateway.RestApi(this, 'RestApi', {
      deployOptions: {
        // Every other method. Without this the only ceiling is the account's
        // default of 10,000 requests a second, all of it billable.
        throttlingRateLimit: 10,
        throttlingBurstLimit: 20,
        methodOptions: {
          '/auth/request-otp/POST': {
            throttlingRateLimit: 2,
            throttlingBurstLimit: 5,
          },
          '/auth/verify-otp/POST': {
            throttlingRateLimit: 5,
            throttlingBurstLimit: 10,
          },
        },
      },
    });

    const frontendOrigin =
      process.env.FRONTEND_ORIGIN ||
      (stage === 'dev' ? 'http://localhost:5173' : 'https://shouldntve.com');

    //   POST /auth/request-otp -> functions/postAuthRequestOtp.ts
    //   POST /auth/verify-otp  -> functions/postAuthVerifyOtp.ts
    //   POST /auth/logout      -> functions/postAuthLogout.ts
    //   GET  /protected     -> functions/getProtected.ts
    //   GET  /users         -> functions/getUsers.ts
    //   POST /users         -> functions/postUsers.ts
    //   PUT  /users         -> functions/putUsers.ts

    const users = api.root.addResource('users');
    // Use configured frontend origin instead of wildcard so preflight returns a specific origin
    users.addCorsPreflight({
      allowOrigins: [frontendOrigin],
      allowMethods: cdk.aws_apigateway.Cors.ALL_METHODS,
      allowHeaders: cdk.aws_apigateway.Cors.DEFAULT_HEADERS,
      allowCredentials: true,
    });

    const table = new cdk.aws_dynamodb.Table(this, 'UsersTable', {
      partitionKey: {
        name: 'PK',
        type: cdk.aws_dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'SK',
        type: cdk.aws_dynamodb.AttributeType.STRING,
      },
      billingMode: cdk.aws_dynamodb.BillingMode.PAY_PER_REQUEST,
    });

    // Every handler behind a login looks up the caller's role.
    const withRoles = (fn: cdk.aws_lambda_nodejs.NodejsFunction) => {
      fn.addEnvironment('USERS_TABLE', table.tableName);
      fn.addEnvironment('ADMIN_EMAILS', process.env.ADMIN_EMAILS || '');
      table.grantReadData(fn);
    };

    const otpTable = new cdk.aws_dynamodb.Table(this, 'AuthOtpsTable', {
      partitionKey: { name: 'PK', type: cdk.aws_dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: cdk.aws_dynamodb.AttributeType.STRING },
      billingMode: cdk.aws_dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'expiresAt',
    });

    const otpSecret = new cdk.aws_secretsmanager.Secret(this, 'OtpSecret', {
      description: 'OTP secret for HMAC hashing of one-time codes',
      generateSecretString: {
        secretStringTemplate: JSON.stringify({}),
        generateStringKey: 'otp',
        passwordLength: 40,
      },
    });

    const jwtSecret = new cdk.aws_secretsmanager.Secret(this, 'JwtSecret', {
      description: 'JWT signing secret for auth tokens',
      generateSecretString: {
        secretStringTemplate: JSON.stringify({}),
        generateStringKey: 'jwt',
        passwordLength: 64,
      },
    });

    const getUsers = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'ListUsers',
      {
        entry: join(__dirname, 'functions', 'getUsers.ts'),
        handler: 'handler',
        environment: {
          TABLE_NAME: table.tableName,
          FRONTEND_ORIGIN: frontendOrigin,
          JWT_SECRET_ARN: jwtSecret.secretArn,
        },
        bundling: {
          minify: true,
          externalModules: [
            '@aws-sdk/client-dynamodb',
            '@aws-sdk/client-secrets-manager',
          ],
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
      }
    );
    withRoles(getUsers);
    table.grantReadData(getUsers);
    jwtSecret.grantRead(getUsers);
    users.addMethod('GET', new cdk.aws_apigateway.LambdaIntegration(getUsers));

    const getProtected = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'ProtectedHandler',
      {
        entry: join(__dirname, 'functions', 'getProtected.ts'),
        handler: 'handler',
        environment: {
          JWT_SECRET_ARN: jwtSecret.secretArn,
          FRONTEND_ORIGIN: frontendOrigin,
        },
        bundling: {
          minify: true,
          externalModules: ['@aws-sdk/client-secrets-manager'],
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
      }
    );
    withRoles(getProtected);
    jwtSecret.grantRead(getProtected);

    const protectedRes = api.root.addResource('protected');
    protectedRes.addCorsPreflight({
      allowOrigins: [frontendOrigin],
      allowMethods: cdk.aws_apigateway.Cors.ALL_METHODS,
      allowHeaders: cdk.aws_apigateway.Cors.DEFAULT_HEADERS,
      allowCredentials: true,
    });
    protectedRes.addMethod(
      'GET',
      new cdk.aws_apigateway.LambdaIntegration(getProtected, {
        proxy: true,
      })
    );

    const postUsers = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'CreateUser',
      {
        entry: join(__dirname, 'functions', 'postUsers.ts'),
        handler: 'handler',
        environment: {
          TABLE_NAME: table.tableName,
          FRONTEND_ORIGIN: frontendOrigin,
          JWT_SECRET_ARN: jwtSecret.secretArn,
        },
        bundling: {
          minify: true,
          externalModules: [
            '@aws-sdk/client-dynamodb',
            '@aws-sdk/client-secrets-manager',
          ],
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
      }
    );
    withRoles(postUsers);
    table.grantWriteData(postUsers);
    jwtSecret.grantRead(postUsers);
    users.addMethod(
      'POST',
      new cdk.aws_apigateway.LambdaIntegration(postUsers)
    );

    const putUsers = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'UpdateUser',
      {
        entry: join(__dirname, 'functions', 'putUsers.ts'),
        handler: 'handler',
        environment: {
          TABLE_NAME: table.tableName,
          JWT_SECRET_ARN: jwtSecret.secretArn,
          FRONTEND_ORIGIN: frontendOrigin,
        },
        bundling: {
          minify: true,
          externalModules: ['@aws-sdk/client-dynamodb'],
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
      }
    );
    withRoles(putUsers);
    table.grantReadWriteData(putUsers);
    jwtSecret.grantRead(putUsers);
    users.addMethod(
      'PUT',
      new cdk.aws_apigateway.LambdaIntegration(putUsers, { proxy: true })
    );

    const putUserRole = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'UpdateUserRole',
      {
        entry: join(__dirname, 'functions', 'putUserRole.ts'),
        handler: 'handler',
        environment: {
          FRONTEND_ORIGIN: frontendOrigin,
          JWT_SECRET_ARN: jwtSecret.secretArn,
        },
        bundling: {
          minify: true,
          externalModules: ['@aws-sdk/client-dynamodb'],
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
      }
    );
    withRoles(putUserRole);
    table.grantWriteData(putUserRole);
    jwtSecret.grantRead(putUserRole);
    const userRole = users.addResource('role');
    userRole.addCorsPreflight({
      allowOrigins: [frontendOrigin],
      allowMethods: cdk.aws_apigateway.Cors.ALL_METHODS,
      allowHeaders: cdk.aws_apigateway.Cors.DEFAULT_HEADERS,
      allowCredentials: true,
    });
    userRole.addMethod(
      'PUT',
      new cdk.aws_apigateway.LambdaIntegration(putUserRole, { proxy: true })
    );

    const postAuthRequestOtp = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'RequestOtp',
      {
        entry: join(__dirname, 'functions', 'postAuthRequestOtp.ts'),
        handler: 'handler',
        environment: {
          TABLE_NAME_OTPS: otpTable.tableName,
          OTP_SECRET_ARN: otpSecret.secretArn,
          SES_FROM_ADDRESS: env.SES_FROM_ADDRESS,
          FRONTEND_ORIGIN: frontendOrigin,
          AUTH_ALLOWED_EMAILS: process.env.AUTH_ALLOWED_EMAILS || '',
          TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY || '',
          ADMIN_EMAILS: process.env.ADMIN_EMAILS || '',
          MAX_FAILED_OR_IGNORED_UNIQUE_LOGIN_EMAILS_PER_DAY:
            process.env.MAX_FAILED_OR_IGNORED_UNIQUE_LOGIN_EMAILS_PER_DAY || '',
        },
        bundling: {
          minify: true,
          externalModules: ['@aws-sdk/client-dynamodb'],
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
        // The 3s default is too tight for the Turnstile check plus sending mail.
        timeout: cdk.Duration.seconds(15),
      }
    );
    otpTable.grantWriteData(postAuthRequestOtp);
    otpTable.grantReadData(postAuthRequestOtp);
    postAuthRequestOtp.addToRolePolicy(
      new cdk.aws_iam.PolicyStatement({
        actions: ['ses:SendEmail', 'ses:SendRawEmail'],
        resources: ['*'],
      })
    );

    const postAuthVerifyOtp = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'VerifyOtp',
      {
        entry: join(__dirname, 'functions', 'postAuthVerifyOtp.ts'),
        handler: 'handler',
        environment: {
          TABLE_NAME_OTPS: otpTable.tableName,
          USERS_TABLE: table.tableName,
          ADMIN_EMAILS: process.env.ADMIN_EMAILS || '',
          MAX_NEW_ACCOUNTS_PER_MONTH:
            process.env.MAX_NEW_ACCOUNTS_PER_MONTH || '',
          OTP_SECRET_ARN: otpSecret.secretArn,
          JWT_SECRET_ARN: jwtSecret.secretArn,
          FRONTEND_ORIGIN: frontendOrigin,
        },
        bundling: {
          minify: true,
          externalModules: ['@aws-sdk/client-dynamodb'],
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
      }
    );
    otpTable.grantReadWriteData(postAuthVerifyOtp);
    table.grantReadWriteData(postAuthVerifyOtp);
    otpSecret.grantRead(postAuthRequestOtp);
    otpSecret.grantRead(postAuthVerifyOtp);
    jwtSecret.grantRead(postAuthVerifyOtp);

    const auth = api.root.addResource('auth');
    const requestOtpRes = auth.addResource('request-otp');
    requestOtpRes.addCorsPreflight({
      allowOrigins: [frontendOrigin],
      allowMethods: cdk.aws_apigateway.Cors.ALL_METHODS,
      allowHeaders: cdk.aws_apigateway.Cors.DEFAULT_HEADERS,
      allowCredentials: true,
    });
    requestOtpRes.addMethod(
      'POST',
      new cdk.aws_apigateway.LambdaIntegration(postAuthRequestOtp, {
        proxy: true,
      })
    );
    const verifyOtpRes = auth.addResource('verify-otp');
    verifyOtpRes.addCorsPreflight({
      allowOrigins: [frontendOrigin],
      allowMethods: cdk.aws_apigateway.Cors.ALL_METHODS,
      allowHeaders: cdk.aws_apigateway.Cors.DEFAULT_HEADERS,
      allowCredentials: true,
    });
    verifyOtpRes.addMethod(
      'POST',
      new cdk.aws_apigateway.LambdaIntegration(postAuthVerifyOtp, {
        proxy: true,
      })
    );

    const postAuthLogout = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'Logout',
      {
        entry: join(__dirname, 'functions', 'postAuthLogout.ts'),
        handler: 'handler',
        environment: {
          FRONTEND_ORIGIN: frontendOrigin,
        },
        bundling: {
          minify: true,
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
      }
    );

    const logoutRes = auth.addResource('logout');
    logoutRes.addCorsPreflight({
      allowOrigins: [frontendOrigin],
      allowMethods: cdk.aws_apigateway.Cors.ALL_METHODS,
      allowHeaders: cdk.aws_apigateway.Cors.DEFAULT_HEADERS,
      allowCredentials: true,
    });
    logoutRes.addMethod(
      'POST',
      new cdk.aws_apigateway.LambdaIntegration(postAuthLogout, { proxy: true })
    );

    // Dev goes without: a web ACL has a monthly charge.
    if (stage === 'prod') {
      // Block a client IP that hammers the auth endpoints.
      const authWaf = new cdk.aws_wafv2.CfnWebACL(this, 'AuthWebAcl', {
        scope: 'REGIONAL',
        defaultAction: { allow: {} },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          metricName: 'AuthWebAcl',
          sampledRequestsEnabled: true,
        },
        rules: [
          {
            name: 'AuthRatePerIp',
            priority: 0,
            action: { block: {} },
            statement: {
              rateBasedStatement: {
                aggregateKeyType: 'IP',
                evaluationWindowSec: 300,
                limit: 50,
                scopeDownStatement: {
                  byteMatchStatement: {
                    fieldToMatch: { uriPath: {} },
                    positionalConstraint: 'CONTAINS',
                    searchString: '/auth/',
                    textTransformations: [{ priority: 0, type: 'LOWERCASE' }],
                  },
                },
              },
            },
            visibilityConfig: {
              cloudWatchMetricsEnabled: true,
              metricName: 'AuthRatePerIp',
              sampledRequestsEnabled: true,
            },
          },
        ],
      });
      new cdk.aws_wafv2.CfnWebACLAssociation(this, 'AuthWebAclAssociation', {
        resourceArn: api.deploymentStage.stageArn,
        webAclArn: authWaf.attrArn,
      });
    }

    new cdk.CfnOutput(this, 'QueueArn', {
      value: queue.queueArn,
      description: 'ARN of the SQS Queue',
      exportName: `${id}-QueueArn`,
    });

    new cdk.CfnOutput(this, 'RestApiUrl', {
      value: api.url,
      description: 'URL of the API Gateway',
      exportName: `${id}-RestApiUrl`,
    });

    // Daily Sports Scores Lambda
    const dailySportsScores = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'DailySportsScores',
      {
        entry: join(__dirname, 'sports', 'functions', 'dailySportsScores.ts'),
        handler: 'handler',
        environment: {
          RECIPIENT_EMAIL: process.env.SPORTS_RECIPIENT_EMAIL || 'kschloeg@gmail.com',
          SES_FROM_ADDRESS: env.SES_FROM_ADDRESS,
          API_SPORTS_KEY: env.API_SPORTS_KEY,
        },
        bundling: {
          minify: true,
          externalModules: ['@aws-sdk/client-ses'],
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
        timeout: cdk.Duration.seconds(60),
        memorySize: 512,
      }
    );

    // Grant SES permissions to send emails
    dailySportsScores.addToRolePolicy(
      new cdk.aws_iam.PolicyStatement({
        actions: ['ses:SendEmail', 'ses:SendRawEmail'],
        resources: ['*'],
      })
    );

    // EventBridge rule to trigger daily at 4am CDT (8:30am UTC)
    // Shifted 1.5 hours earlier from the original 10:00 UTC to compensate for DST.
    const dailySportsRule = new cdk.aws_events.Rule(this, 'DailySportsScoresRule', {
      enabled: false,
      schedule: cdk.aws_events.Schedule.cron({
        minute: '30',
        hour: '8', // 4am CDT = 8:30am UTC, adjusted for DST drift
        day: '*',
        month: '*',
        year: '*',
      }),
      description: 'Trigger daily sports scores check at 4am CDT (disabled)',
    });

    // Add Lambda as target for the rule
    dailySportsRule.addTarget(
      new cdk.aws_events_targets.LambdaFunction(dailySportsScores)
    );

    new cdk.CfnOutput(this, 'DailySportsScoresLambdaArn', {
      value: dailySportsScores.functionArn,
      description: 'ARN of the Daily Sports Scores Lambda',
      exportName: `${id}-DailySportsScoresLambdaArn`,
    });

    // API endpoint to manually trigger sports scores
    const postSportsScoresTrigger = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'TriggerSportsScores',
      {
        entry: join(__dirname, 'sports', 'functions', 'postSportsScoresTrigger.ts'),
        handler: 'handler',
        environment: {
          JWT_SECRET_ARN: jwtSecret.secretArn,
          FRONTEND_ORIGIN: frontendOrigin,
          SPORTS_LAMBDA_ARN: dailySportsScores.functionArn,
        },
        bundling: {
          minify: true,
          externalModules: ['@aws-sdk/client-lambda', '@aws-sdk/client-secrets-manager'],
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
      }
    );
    withRoles(postSportsScoresTrigger);
    jwtSecret.grantRead(postSportsScoresTrigger);
    dailySportsScores.grantInvoke(postSportsScoresTrigger);

    const sportsResource = api.root.addResource('sports');
    const triggerResource = sportsResource.addResource('trigger');
    triggerResource.addCorsPreflight({
      allowOrigins: [frontendOrigin],
      allowMethods: cdk.aws_apigateway.Cors.ALL_METHODS,
      allowHeaders: cdk.aws_apigateway.Cors.DEFAULT_HEADERS,
      allowCredentials: true,
    });
    triggerResource.addMethod(
      'POST',
      new cdk.aws_apigateway.LambdaIntegration(postSportsScoresTrigger, {
        proxy: true,
      })
    );

    // Polymarket search endpoint
    const getPolymarketSearch = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'GetPolymarketSearch',
      {
        entry: join(__dirname, 'polymarket', 'functions', 'getPolymarketSearch.ts'),
        handler: 'handler',
        environment: {
          FRONTEND_ORIGIN: frontendOrigin,
          JWT_SECRET_ARN: jwtSecret.secretArn,
        },
        bundling: {
          minify: true,
          externalModules: ['@aws-sdk/client-secrets-manager'],
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
        timeout: cdk.Duration.seconds(30),
      }
    );
    withRoles(getPolymarketSearch);
    jwtSecret.grantRead(getPolymarketSearch);

    const polymarketResource = api.root.addResource('polymarket');
    const searchResource = polymarketResource.addResource('search');
    searchResource.addCorsPreflight({
      allowOrigins: [frontendOrigin],
      allowMethods: cdk.aws_apigateway.Cors.ALL_METHODS,
      allowHeaders: cdk.aws_apigateway.Cors.DEFAULT_HEADERS,
      allowCredentials: true,
    });
    searchResource.addMethod(
      'GET',
      new cdk.aws_apigateway.LambdaIntegration(getPolymarketSearch, {
        proxy: true,
      })
    );

    // Psychic prediction endpoints
    const psychicTable = new cdk.aws_dynamodb.Table(this, 'PsychicPredictionsTable', {
      partitionKey: {
        name: 'PK',
        type: cdk.aws_dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'SK',
        type: cdk.aws_dynamodb.AttributeType.STRING,
      },
      billingMode: cdk.aws_dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'expiresAt', // only quota counters set it
    });

    // Add GSI for listing predictions
    psychicTable.addGlobalSecondaryIndex({
      indexName: 'GSI1',
      partitionKey: {
        name: 'GSI1PK',
        type: cdk.aws_dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'GSI1SK',
        type: cdk.aws_dynamodb.AttributeType.STRING,
      },
    });

    // POST /psychic/create
    const postPsychicCreate = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'PostPsychicCreate',
      {
        entry: join(__dirname, 'psychic', 'functions', 'postPsychicCreate.ts'),
        handler: 'handler',
        environment: {
          PSYCHIC_DAILY_LIMIT_PER_USER: process.env.PSYCHIC_DAILY_LIMIT_PER_USER || '',
          PSYCHIC_DAILY_LIMIT_TOTAL: process.env.PSYCHIC_DAILY_LIMIT_TOTAL || '',
          TABLE_NAME: psychicTable.tableName,
          PEXELS_API_KEY: env.PEXELS_API_KEY,
          FRONTEND_ORIGIN: frontendOrigin,
          JWT_SECRET_ARN: jwtSecret.secretArn,
        },
        bundling: {
          minify: true,
          externalModules: ['@aws-sdk/client-dynamodb', '@aws-sdk/client-secrets-manager'],
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
        timeout: cdk.Duration.seconds(30),
      }
    );
    withRoles(postPsychicCreate);
    psychicTable.grantWriteData(postPsychicCreate);
    jwtSecret.grantRead(postPsychicCreate);

    // POST /psychic/predict
    const postPsychicPredict = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'PostPsychicPredict',
      {
        entry: join(__dirname, 'psychic', 'functions', 'postPsychicPredict.ts'),
        handler: 'handler',
        environment: {
          PSYCHIC_DAILY_LIMIT_PER_USER: process.env.PSYCHIC_DAILY_LIMIT_PER_USER || '',
          PSYCHIC_DAILY_LIMIT_TOTAL: process.env.PSYCHIC_DAILY_LIMIT_TOTAL || '',
          TABLE_NAME: psychicTable.tableName,
          ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
          FRONTEND_ORIGIN: frontendOrigin,
          JWT_SECRET_ARN: jwtSecret.secretArn,
        },
        bundling: {
          minify: true,
          externalModules: ['@aws-sdk/client-dynamodb', '@aws-sdk/client-secrets-manager'],
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
        timeout: cdk.Duration.seconds(60),
      }
    );
    withRoles(postPsychicPredict);
    psychicTable.grantReadWriteData(postPsychicPredict);
    jwtSecret.grantRead(postPsychicPredict);

    // POST /psychic/reveal
    const postPsychicReveal = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'PostPsychicReveal',
      {
        entry: join(__dirname, 'psychic', 'functions', 'postPsychicReveal.ts'),
        handler: 'handler',
        environment: {
          TABLE_NAME: psychicTable.tableName,
          FRONTEND_ORIGIN: frontendOrigin,
          JWT_SECRET_ARN: jwtSecret.secretArn,
        },
        bundling: {
          minify: true,
          externalModules: ['@aws-sdk/client-dynamodb', '@aws-sdk/client-secrets-manager'],
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
        timeout: cdk.Duration.seconds(30),
      }
    );
    withRoles(postPsychicReveal);
    psychicTable.grantReadWriteData(postPsychicReveal);
    jwtSecret.grantRead(postPsychicReveal);

    // GET /psychic/{predictionId}
    const getPsychic = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'GetPsychic',
      {
        entry: join(__dirname, 'psychic', 'functions', 'getPsychic.ts'),
        handler: 'handler',
        environment: {
          TABLE_NAME: psychicTable.tableName,
          FRONTEND_ORIGIN: frontendOrigin,
          JWT_SECRET_ARN: jwtSecret.secretArn,
        },
        bundling: {
          minify: true,
          externalModules: ['@aws-sdk/client-dynamodb', '@aws-sdk/client-secrets-manager'],
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
        timeout: cdk.Duration.seconds(30),
      }
    );
    withRoles(getPsychic);
    psychicTable.grantReadData(getPsychic);
    jwtSecret.grantRead(getPsychic);

    // GET /psychic
    const getPsychicList = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'GetPsychicList',
      {
        entry: join(__dirname, 'psychic', 'functions', 'getPsychicList.ts'),
        handler: 'handler',
        environment: {
          TABLE_NAME: psychicTable.tableName,
          FRONTEND_ORIGIN: frontendOrigin,
          JWT_SECRET_ARN: jwtSecret.secretArn,
        },
        bundling: {
          minify: true,
          externalModules: ['@aws-sdk/client-dynamodb', '@aws-sdk/client-secrets-manager'],
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
        timeout: cdk.Duration.seconds(30),
      }
    );
    withRoles(getPsychicList);
    psychicTable.grantReadData(getPsychicList);
    jwtSecret.grantRead(getPsychicList);

    // DELETE /psychic/{predictionId}
    const deletePsychic = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'DeletePsychic',
      {
        entry: join(__dirname, 'psychic', 'functions', 'deletePsychic.ts'),
        handler: 'handler',
        environment: {
          TABLE_NAME: psychicTable.tableName,
          FRONTEND_ORIGIN: frontendOrigin,
          JWT_SECRET_ARN: jwtSecret.secretArn,
        },
        bundling: {
          minify: true,
          externalModules: ['@aws-sdk/client-dynamodb', '@aws-sdk/client-secrets-manager'],
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
        timeout: cdk.Duration.seconds(30),
      }
    );
    withRoles(deletePsychic);
    psychicTable.grantReadWriteData(deletePsychic);
    jwtSecret.grantRead(deletePsychic);

    // POST /psychic/{predictionId}/test
    const postPsychicTest = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'PostPsychicTest',
      {
        entry: join(__dirname, 'psychic', 'functions', 'postPsychicTest.ts'),
        handler: 'handler',
        environment: {
          PSYCHIC_DAILY_LIMIT_PER_USER: process.env.PSYCHIC_DAILY_LIMIT_PER_USER || '',
          PSYCHIC_DAILY_LIMIT_TOTAL: process.env.PSYCHIC_DAILY_LIMIT_TOTAL || '',
          TABLE_NAME: psychicTable.tableName,
          ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
          FRONTEND_ORIGIN: frontendOrigin,
          JWT_SECRET_ARN: jwtSecret.secretArn,
        },
        bundling: {
          minify: true,
          externalModules: [
            '@aws-sdk/client-dynamodb',
            '@aws-sdk/client-secrets-manager',
          ],
        },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
        timeout: cdk.Duration.seconds(60),
      }
    );
    withRoles(postPsychicTest);
    psychicTable.grantReadWriteData(postPsychicTest); // writes quota counts
    jwtSecret.grantRead(postPsychicTest);

    // Set up API Gateway resources
    const psychicResource = api.root.addResource('psychic');
    psychicResource.addCorsPreflight({
      allowOrigins: [frontendOrigin],
      allowMethods: cdk.aws_apigateway.Cors.ALL_METHODS,
      allowHeaders: cdk.aws_apigateway.Cors.DEFAULT_HEADERS,
      allowCredentials: true,
    });

    // POST /psychic/create
    const createResource = psychicResource.addResource('create');
    createResource.addCorsPreflight({
      allowOrigins: [frontendOrigin],
      allowMethods: cdk.aws_apigateway.Cors.ALL_METHODS,
      allowHeaders: cdk.aws_apigateway.Cors.DEFAULT_HEADERS,
      allowCredentials: true,
    });
    createResource.addMethod(
      'POST',
      new cdk.aws_apigateway.LambdaIntegration(postPsychicCreate, {
        proxy: true,
      })
    );

    // POST /psychic/predict
    const predictResource = psychicResource.addResource('predict');
    predictResource.addCorsPreflight({
      allowOrigins: [frontendOrigin],
      allowMethods: cdk.aws_apigateway.Cors.ALL_METHODS,
      allowHeaders: cdk.aws_apigateway.Cors.DEFAULT_HEADERS,
      allowCredentials: true,
    });
    predictResource.addMethod(
      'POST',
      new cdk.aws_apigateway.LambdaIntegration(postPsychicPredict, {
        proxy: true,
      })
    );

    // POST /psychic/reveal
    const revealResource = psychicResource.addResource('reveal');
    revealResource.addCorsPreflight({
      allowOrigins: [frontendOrigin],
      allowMethods: cdk.aws_apigateway.Cors.ALL_METHODS,
      allowHeaders: cdk.aws_apigateway.Cors.DEFAULT_HEADERS,
      allowCredentials: true,
    });
    revealResource.addMethod(
      'POST',
      new cdk.aws_apigateway.LambdaIntegration(postPsychicReveal, {
        proxy: true,
      })
    );

    // GET /psychic (list)
    psychicResource.addMethod(
      'GET',
      new cdk.aws_apigateway.LambdaIntegration(getPsychicList, {
        proxy: true,
      })
    );

    // GET /psychic/{predictionId}
    const predictionIdResource = psychicResource.addResource('{predictionId}');
    predictionIdResource.addCorsPreflight({
      allowOrigins: [frontendOrigin],
      allowMethods: cdk.aws_apigateway.Cors.ALL_METHODS,
      allowHeaders: cdk.aws_apigateway.Cors.DEFAULT_HEADERS,
      allowCredentials: true,
    });
    predictionIdResource.addMethod(
      'GET',
      new cdk.aws_apigateway.LambdaIntegration(getPsychic, {
        proxy: true,
      })
    );

    // DELETE /psychic/{predictionId}
    predictionIdResource.addMethod(
      'DELETE',
      new cdk.aws_apigateway.LambdaIntegration(deletePsychic, {
        proxy: true,
      })
    );

    // POST /psychic/{predictionId}/test
    const testResource = predictionIdResource.addResource('test');
    testResource.addCorsPreflight({
      allowOrigins: [frontendOrigin],
      allowMethods: cdk.aws_apigateway.Cors.ALL_METHODS,
      allowHeaders: cdk.aws_apigateway.Cors.DEFAULT_HEADERS,
      allowCredentials: true,
    });
    testResource.addMethod(
      'POST',
      new cdk.aws_apigateway.LambdaIntegration(postPsychicTest, {
        proxy: true,
      })
    );

    // Usage and security report, emailed every 14 days and on demand.
    const reportEmail = process.env.REPORT_EMAIL?.trim() || '';
    // Optional: `true`, or a Bedrock model or inference profile ID. Empty is off.
    const setting = process.env.REPORT_LLM_MODEL?.trim() || '';
    const reportModel =
      setting === 'true'
        ? 'deepseek.v3.2'
        : setting === 'false'
          ? ''
          : setting;
    // A model ID (provider.name), perhaps behind a us. or global. profile.
    const MODEL_ID = /^((us|global)\.)?[a-z0-9-]+\.[a-z0-9.:-]+$/;
    if (reportModel && !MODEL_ID.test(reportModel)) {
      throw new Error(
        'REPORT_LLM_MODEL must be true, false, or a Bedrock model ID such as deepseek.v3.2'
      );
    }
    // Every function so far; the report itself is left out.
    const reportLogGroups = this.node
      .findAll()
      .filter(
        (c): c is cdk.aws_lambda_nodejs.NodejsFunction =>
          c instanceof cdk.aws_lambda_nodejs.NodejsFunction
      )
      .map((fn) => `/aws/lambda/${fn.functionName}`);

    const sendReport = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'SendReport',
      {
        entry: join(__dirname, 'reports', 'functions', 'sendReport.ts'),
        handler: 'handler',
        environment: {
          REPORT_EMAIL: reportEmail,
          REPORT_LOG_GROUPS: cdk.Fn.join(',', reportLogGroups),
          SES_FROM_ADDRESS: env.SES_FROM_ADDRESS,
          REPORT_LLM_MODEL: reportModel,
        },
        bundling: { minify: true, externalModules: ['@aws-sdk/*'] },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
        // Reading the logs, then up to four minutes for the model.
        timeout: cdk.Duration.minutes(reportModel ? 10 : 5),
        memorySize: 512,
        // A retry after a late failure could email the report twice.
        retryAttempts: 0,
      }
    );
    sendReport.addToRolePolicy(
      new cdk.aws_iam.PolicyStatement({
        actions: ['logs:FilterLogEvents'],
        resources: reportLogGroups.map((name) =>
          this.formatArn({
            service: 'logs',
            resource: 'log-group',
            resourceName: `${name}:*`,
            arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
          })
        ),
      })
    );
    sendReport.addToRolePolicy(
      new cdk.aws_iam.PolicyStatement({
        actions: ['ses:SendEmail'],
        resources: ['*'],
      })
    );

    if (reportModel) {
      // The model is told who the admins are.
      withRoles(sendReport);
      const model = reportModel.replace(/^(us|global)\./, '');
      const profile =
        model === reportModel
          ? undefined
          : this.formatArn({
              service: 'bedrock',
              resource: 'inference-profile',
              resourceName: reportModel,
            });
      // A profile picks the region, and needs both itself and the model
      // behind it. A plain model ID runs in this stack's region.
      if (profile) {
        sendReport.addToRolePolicy(
          new cdk.aws_iam.PolicyStatement({
            actions: ['bedrock:InvokeModel'],
            resources: [profile],
          })
        );
      }
      sendReport.addToRolePolicy(
        new cdk.aws_iam.PolicyStatement({
          actions: ['bedrock:InvokeModel'],
          resources: [
            `arn:${this.partition}:bedrock:${profile ? '*' : this.region}::foundation-model/${model}`,
          ],
          conditions: profile
            ? { StringLike: { 'bedrock:InferenceProfileArn': profile } }
            : undefined,
        })
      );
    }

    new cdk.aws_events.Rule(this, 'ReportRule', {
      enabled: reportEmail !== '',
      schedule: cdk.aws_events.Schedule.rate(cdk.Duration.days(14)),
      description: 'Email the usage and security report',
      targets: [new cdk.aws_events_targets.LambdaFunction(sendReport)],
    });

    const postReportTrigger = new cdk.aws_lambda_nodejs.NodejsFunction(
      this,
      'TriggerReport',
      {
        entry: join(__dirname, 'reports', 'functions', 'postReportTrigger.ts'),
        handler: 'handler',
        environment: {
          JWT_SECRET_ARN: jwtSecret.secretArn,
          FRONTEND_ORIGIN: frontendOrigin,
          REPORT_EMAIL: reportEmail,
          REPORT_LAMBDA_ARN: sendReport.functionArn,
        },
        bundling: { minify: true, externalModules: ['@aws-sdk/*'] },
        runtime: cdk.aws_lambda.Runtime.NODEJS_24_X,
      }
    );
    withRoles(postReportTrigger);
    jwtSecret.grantRead(postReportTrigger);
    sendReport.grantInvoke(postReportTrigger);

    const reportSendResource = api.root.addResource('reports').addResource('send');
    reportSendResource.addCorsPreflight({
      allowOrigins: [frontendOrigin],
      allowMethods: cdk.aws_apigateway.Cors.ALL_METHODS,
      allowHeaders: cdk.aws_apigateway.Cors.DEFAULT_HEADERS,
      allowCredentials: true,
    });
    reportSendResource.addMethod(
      'POST',
      new cdk.aws_apigateway.LambdaIntegration(postReportTrigger, {
        proxy: true,
      })
    );

    // Lambda keeps logs forever by default. Thirteen months allows
    // year-on-year reports without holding email and IP addresses for longer.
    for (const fn of this.node.findAll()) {
      if (fn instanceof cdk.aws_lambda_nodejs.NodejsFunction) {
        new cdk.aws_logs.LogRetention(this, `${fn.node.id}LogRetention`, {
          logGroupName: `/aws/lambda/${fn.functionName}`,
          retention: cdk.aws_logs.RetentionDays.THIRTEEN_MONTHS,
        });
      }
    }
  }
}
