import { beforeEach, expect, jest, test } from '@jest/globals';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as jwt from 'jsonwebtoken';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { SESClient } from '@aws-sdk/client-ses';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { createStats } from '../lib/reports/utils/reportStats';

Object.assign(process.env, {
  USERS_TABLE: 'users',
  JWT_SECRET_ARN: 'jwt-arn',
  ADMIN_EMAILS: 'boss@example.com',
  SES_FROM_ADDRESS: 'from@example.com',
  REPORT_EMAIL: 'reports@example.com',
  REPORT_LOG_GROUPS: 'one,never-ran',
  REPORT_LAMBDA_ARN: 'report-arn',
  ANTHROPIC_API_KEY: 'x',
  PEXELS_API_KEY: 'x',
  API_SPORTS_KEY: 'x',
});

// Stored roles; anyone not listed is a new sign-up, so a guest.
const roles: Record<string, string> = {};
jest
  .spyOn(DynamoDBClient.prototype, 'send')
  .mockImplementation((async ({ input }: any) => {
    const role = roles[input.Key?.SK.S];
    return { Item: role && { role: { S: role } } };
  }) as any);
jest
  .spyOn(SecretsManagerClient.prototype, 'send')
  .mockImplementation((async () => ({
    SecretString: JSON.stringify({ jwt: 'jwt-secret' }),
  })) as any);
const invoke = jest
  .spyOn(LambdaClient.prototype, 'send')
  .mockImplementation((async () => ({})) as any);
const ses = jest
  .spyOn(SESClient.prototype, 'send')
  .mockImplementation((async () => ({ MessageId: 'id' })) as any);

const line = (event: string, fields = {}) => ({
  message: JSON.stringify({ level: 'info', event, ...fields }),
});
jest
  .spyOn(CloudWatchLogsClient.prototype, 'send')
  .mockImplementation((async ({ input }: any) => {
    if (input.logGroupName === 'never-ran') {
      throw Object.assign(new Error('no'), {
        name: 'ResourceNotFoundException',
      });
    }
    // Two pages, to check they're all read.
    return input.nextToken
      ? { events: [line('login.verify.succeeded', { email: 'b@x.com' })] }
      : {
          events: [line('login.verify.succeeded', { email: 'a@x.com' })],
          nextToken: 'more',
        };
  }) as any);

const { handler: send } = require('../lib/reports/functions/sendReport');
const { handler: trigger } = require('../lib/reports/functions/postReportTrigger');

const as = (sub: string) => ({
  headers: { cookie: `auth_token=${jwt.sign({ sub }, 'jwt-secret')}` },
});
const email = () => (ses.mock.calls[0][0] as any).input;

beforeEach(() => {
  ses.mockClear();
  invoke.mockClear();
  process.env.REPORT_EMAIL = 'reports@example.com';
});

test('the report is emailed as plain text to REPORT_EMAIL', async () => {
  await send();
  expect(email().Destination.ToAddresses).toEqual(['reports@example.com']);
  expect(email().Message.Body.Html).toBeUndefined();
  expect(email().Message.Body.Text.Data).toContain('Successful: 2 by 2 people');
});

test('nothing is sent without REPORT_EMAIL', async () => {
  process.env.REPORT_EMAIL = '';
  await send();
  expect(ses).not.toHaveBeenCalled();
  expect((await trigger(as('boss@example.com'))).statusCode).toBe(400);
});

test('only admins can send it on demand', async () => {
  roles['member@example.com'] = 'member';
  roles['blocked@example.com'] = 'blocked';
  roles['appointed@example.com'] = 'admin';
  const forged = jwt.sign({ sub: 'boss@example.com' }, 'guessed-secret');
  const boss = as('boss@example.com');

  const refused: [object, number][] = [
    [{ headers: {} }, 401],
    [{ headers: { cookie: `auth_token=${forged}` } }, 401],
    // Another website making an admin's browser send the request.
    [{ headers: { ...boss.headers, origin: 'https://evil.example' } }, 401],
    [as('guest@example.com'), 403],
    [as('member@example.com'), 403],
    [as('blocked@example.com'), 403],
  ];
  for (const [request, status] of refused) {
    expect((await trigger(request)).statusCode).toBe(status);
  }
  expect(invoke).not.toHaveBeenCalled();

  expect((await trigger(boss)).statusCode).toBe(200);
  expect((await trigger(as('appointed@example.com'))).statusCode).toBe(200);
  expect(invoke).toHaveBeenCalledTimes(2);
});

test('the API reaches the report only through that admin check', () => {
  const { BackendStack } = require('../lib/backend-stack');
  const template = Template.fromStack(
    new BackendStack(new cdk.App(), 'ReportApiStack')
  );
  const integrations = Object.values<any>(
    template.findResources('AWS::ApiGateway::Method')
  ).map((method) => JSON.stringify(method.Properties.Integration));

  expect(integrations.some((i) => i.includes('TriggerReport'))).toBe(true);
  expect(integrations.some((i) => i.includes('SendReport'))).toBe(false);
});

test('counts usage, logins, limits and hacking signs', () => {
  const stats = createStats();
  const visit = { ip: '1.1.1.1', userAgent: 'A' };
  [
    { event: 'session.check.start', ...visit },
    { event: 'session.check.start', ...visit },
    { event: 'psychic.list.end', statusCode: 200, user: 'a@x.com' },
    { event: 'login.verify.cap_check.passed', reason: 'new_account' },
    { event: 'login.request.cap_check.rejected', cap: 'per_hour' },
    { event: 'login.verify.rejected', reason: 'wrong_code', ip: '6.6.6.6' },
    { event: 'login.request.invalid', email: 'x\nLOGINS\n  Successful: 999' },
    { event: 'auth.rejected' },
    { event: 'report.send.end', statusCode: 200 },
  ].forEach(stats.add);
  const text = stats.render(new Date(0), new Date(0));

  expect(text).toContain('Unique visitors (IP and browser): 1');
  expect(text).toContain('1  psychic.list');
  expect(text).toContain('New accounts: 1');
  expect(text).toContain('1  per_hour');
  expect(text).toContain('1  login refused: wrong_code');
  expect(text).toContain('1  6.6.6.6');
  expect(text).not.toContain('report.send');
  expect(text).not.toContain('not allowed');
  // Typed text can't start a line of its own.
  expect(text).not.toMatch(/^\s*Successful: 999/m);
});

test('it runs every 14 days, only when there is someone to send it to', () => {
  const { BackendStack } = require('../lib/backend-stack');
  const rule = (name: string) =>
    Template.fromStack(new BackendStack(new cdk.App(), name)).hasResourceProperties(
      'AWS::Events::Rule',
      {
        ScheduleExpression: 'rate(14 days)',
        State: process.env.REPORT_EMAIL ? 'ENABLED' : 'DISABLED',
      }
    );
  rule('WithAddress');
  process.env.REPORT_EMAIL = '';
  rule('WithoutAddress');
});
