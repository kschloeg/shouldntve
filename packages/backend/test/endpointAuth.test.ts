import { beforeEach, expect, jest, test } from '@jest/globals';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as jwt from 'jsonwebtoken';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

Object.assign(process.env, {
  TABLE_NAME: 'users',
  JWT_SECRET_ARN: 'jwt-arn',
  FRONTEND_ORIGIN: 'https://app.example.com',
  ADMIN_EMAILS: ' Admin@Example.com ',
  SES_FROM_ADDRESS: 'test-value',
  ANTHROPIC_API_KEY: 'test-value',
  PEXELS_API_KEY: 'test-value',
  API_SPORTS_KEY: 'test-value',
});

// uuid ships as ES modules only, which Jest can't load.
jest.mock('uuid', () => ({ v4: () => 'test-id' }));

const db = jest
  .spyOn(DynamoDBClient.prototype, 'send')
  .mockImplementation((async () => ({ Items: [] })) as any);
const logs = jest.spyOn(console, 'log').mockImplementation(() => {});
jest.spyOn(console, 'error').mockImplementation(() => {});
jest
  .spyOn(SecretsManagerClient.prototype, 'send')
  .mockImplementation((async () => ({
    SecretString: JSON.stringify({ jwt: 'jwt-secret' }),
  })) as any);

const { handler: getUsers } = require('../lib/functions/getUsers');
const { handler: postUsers } = require('../lib/functions/postUsers');
const {
  handler: psychicTest,
} = require('../lib/psychic/functions/postPsychicTest');

const tokenFor = (sub: string, secret = 'jwt-secret') =>
  jwt.sign({ sub }, secret);
const as = (sub: string) => ({ cookie: `auth_token=${tokenFor(sub)}` });
const userBody = (email: string) =>
  JSON.stringify({ email, firstName: 'A', lastName: 'B' });
// Everything but the role lookups.
const sent = () =>
  db.mock.calls
    .filter((call) => call[0].constructor.name !== 'GetItemCommand')
    .map((call) => (call[0] as any).input);

beforeEach(() => {
  db.mockClear();
  logs.mockClear();
});

test.each([
  ['GET /users', getUsers, {}],
  ['POST /users', postUsers, { body: userBody('a@example.com') }],
  [
    'POST /psychic/{id}/test',
    psychicTest,
    { pathParameters: { predictionId: 'p' }, body: '{"predictionText":"x"}' },
  ],
])('%s returns 401 without a valid login', async (_name, handler, event) => {
  const forged = `auth_token=${tokenFor('admin@example.com', 'wrong')}`;
  for (const headers of [undefined, {}, { cookie: forged }]) {
    const res = await handler({ ...event, headers });
    expect(res.statusCode).toBe(401);
    expect(res.headers['Access-Control-Allow-Origin']).toBe(
      'https://app.example.com'
    );
  }
  expect(db).not.toHaveBeenCalled();
});

test('GET /users limits a non-admin to their own record', async () => {
  const res = await getUsers({ headers: as('a@example.com') });
  expect(res.statusCode).toBe(200);
  expect(sent()[0].KeyConditions.SK.AttributeValueList).toEqual([
    { S: 'a@example.com' },
  ]);
});

test('GET /users returns every record to an admin', async () => {
  await getUsers({ headers: as('admin@example.com') });
  expect(sent()[0].KeyConditions.SK).toBeUndefined();
});

test('POST /users lets a non-admin write only their own record', async () => {
  const headers = as('a@example.com');
  const other = await postUsers({ headers, body: userBody('b@example.com') });
  expect(other.statusCode).toBe(403);
  expect(sent()).toEqual([]);

  const own = await postUsers({ headers, body: userBody(' A@Example.com ') });
  expect(own.statusCode).toBe(200);
  expect(sent()[0].Key.SK).toEqual({ S: 'a@example.com' });
});

test('POST /users lets an admin write any record', async () => {
  const res = await postUsers({
    headers: as('admin@example.com'),
    body: userBody('b@example.com'),
  });
  expect(res.statusCode).toBe(200);
});

test('psychic test does not log the auth cookie', async () => {
  const headers = as('a@example.com');
  const { sink } = require('../lib/utils/log');
  const lines = jest.spyOn(sink, 'write').mockImplementation(() => {});
  await psychicTest({ headers });
  expect(lines).toHaveBeenCalled();
  expect(JSON.stringify(lines.mock.calls)).not.toContain('auth_token');
});

test('Lambdas behind a login can read the JWT secret', () => {
  const Backend = require('../lib/backend-stack');
  const template = Template.fromStack(
    new Backend.BackendStack(new cdk.App(), 'EndpointAuthStack')
  );
  const functions = template.findResources('AWS::Lambda::Function');

  for (const prefix of ['ListUsers', 'CreateUser', 'PostPsychicTest']) {
    const [, fn] = Object.entries<any>(functions).find(([id]) =>
      id.startsWith(prefix)
    )!;
    expect(fn.Properties.Environment.Variables.JWT_SECRET_ARN).toBeDefined();

    const role = fn.Properties.Role['Fn::GetAtt'][0];
    const granted = Object.values<any>(
      template.findResources('AWS::IAM::Policy')
    ).filter((p) => p.Properties.Roles.some((r: any) => r.Ref === role));
    expect(JSON.stringify(granted)).toContain('secretsmanager:GetSecretValue');
  }
});
