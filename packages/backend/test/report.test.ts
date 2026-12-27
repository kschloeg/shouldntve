import { beforeEach, expect, jest, test } from '@jest/globals';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as jwt from 'jsonwebtoken';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { SESClient } from '@aws-sdk/client-ses';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { createSample } from '../lib/reports/utils/reportAnalysis';
import { toHtml } from '../lib/reports/utils/reportHtml';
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
    if (input.KeyConditionExpression) {
      return {
        Items: Object.entries(roles)
          .filter(([, role]) => role === 'admin')
          .map(([email]) => ({ SK: { S: email } })),
      };
    }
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

const bedrock = jest
  .spyOn(BedrockRuntimeClient.prototype, 'send')
  .mockImplementation((async () => answer('Nothing needs attention.')) as any);
function answer(text: string) {
  return {
    output: {
      message: {
        // Reasoning models send their thinking too, which isn't for the email.
        content: [
          { reasoningContent: { reasoningText: { text: 'thinking' } } },
          { text },
        ],
      },
    },
    stopReason: 'end_turn',
    usage: { inputTokens: 1, outputTokens: 1 },
  };
}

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
  bedrock.mockClear();
  process.env.REPORT_EMAIL = 'reports@example.com';
  delete process.env.REPORT_LLM_MODEL;
});

test('the report is emailed to REPORT_EMAIL', async () => {
  await send();
  expect(email().Destination.ToAddresses).toEqual(['reports@example.com']);
  const html = email().Message.Body.Html.Data;
  expect(html).toContain('<strong>LOGINS</strong>');
  expect(html).toContain('<em>Signs</em>');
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

const MODEL = 'deepseek.v3.2';
const body = () => email().Message.Body.Text.Data as string;

test('no model is asked unless REPORT_LLM_MODEL is set', async () => {
  await send();
  expect(bedrock).not.toHaveBeenCalled();
  expect(body()).not.toContain('OBSERVATIONS');
});

test("the model's observations follow the counted report", async () => {
  process.env.REPORT_LLM_MODEL = MODEL;
  bedrock.mockImplementationOnce(
    (async () => answer('Visit http://evil.example')) as any
  );
  await send();
  const request = (bedrock.mock.calls[0][0] as any).input;
  expect(request.modelId).toBe(MODEL);
  expect(request.messages[0].content[0].text).toContain('a@x.com');
  expect(body()).not.toContain('thinking');
  expect(body().indexOf('Successful: 2')).toBeLessThan(
    body().indexOf("MODEL'S OBSERVATIONS")
  );
  // Not a link, even if the model is talked into writing one.
  expect(body()).toContain('hxxp://evil.example');
});

test('the model is told who the admins are', async () => {
  process.env.REPORT_LLM_MODEL = MODEL;
  roles['second@example.com'] = 'admin';
  roles['friend@example.com'] = 'member';
  await send();
  const system = (bedrock.mock.calls[0][0] as any).input.system[0].text;
  expect(system).toMatch(/^Admins: .*boss@example.com/m);
  expect(system).toMatch(/^Admins: .*second@example.com/m);
  expect(system).not.toContain('friend@example.com');
  expect(system).toContain('report only that');
  expect(system).toContain('Nothing about what admins did');
});

test('the counted report still goes out when the model fails', async () => {
  process.env.REPORT_LLM_MODEL = MODEL;
  bedrock.mockImplementationOnce((async () => {
    throw new Error('AccessDenied');
  }) as any);
  await send();
  expect(body()).toContain('Successful: 2');
  expect(body()).toContain('Not available this time');
});

test('the lines sent are limited, newest and warnings first', () => {
  const sample = createSample(300);
  const at = (n: number, level = 'info') => ({
    time: `2026-01-01T00:00:${String(n).padStart(2, '0')}Z`,
    level,
    event: 'login.request.start',
    headers: 'not sent',
  });
  sample.add(at(0, 'warn'));
  for (let n = 1; n < 40; n++) sample.add(at(n));
  sample.add({ level: 'info', event: 'report.send.start' });
  const { lines, omitted } = sample.take();

  expect(lines.join('\n').length).toBeLessThanOrEqual(300);
  expect(lines[0]).toContain('00:00Z');
  expect(lines[lines.length - 1]).toContain('00:39Z');
  expect(lines.join()).not.toContain('not sent');
  expect(omitted).toBe(40 - lines.length);
});

test('Bedrock is allowed only for the model named', () => {
  const { BackendStack } = require('../lib/backend-stack');
  const policies = (name: string) =>
    JSON.stringify(
      Template.fromStack(new BackendStack(new cdk.App(), name)).findResources(
        'AWS::IAM::Policy'
      )
    );
  expect(policies('NoModel')).not.toContain('bedrock:');

  process.env.REPORT_LLM_MODEL = 'true';
  const allowed = policies('JustTrue');
  expect(allowed).toContain(`::foundation-model/${MODEL}`);
  expect(allowed).not.toContain('inference-profile');

  // A profile needs itself as well as the model behind it.
  process.env.REPORT_LLM_MODEL = 'us.anthropic.claude-opus-5-5';
  const profile = policies('Profile');
  expect(profile).toContain(
    'inference-profile/us.anthropic.claude-opus-5-5'
  );
  expect(profile).toContain('foundation-model/anthropic.claude-opus-5-5');

  process.env.REPORT_LLM_MODEL = 'false';
  expect(policies('JustFalse')).not.toContain('bedrock:');

  process.env.REPORT_LLM_MODEL = '*';
  expect(() => policies('BadModel')).toThrow('REPORT_LLM_MODEL');
});

test('nothing quoted in the report becomes markup or a header', () => {
  const html = toHtml(
    'title\n  <img src=x>\n  Signs',
    "MODEL'S OBSERVATIONS\n<a href=x>click</a>\nLOGINS"
  );
  expect(html).not.toContain('<img');
  expect(html).not.toContain('<a ');
  expect(html).not.toContain('<em>');
  expect(html).not.toContain('<strong>LOGINS');
  expect(html).toContain('<strong>MODEL&#39;S OBSERVATIONS</strong>');
});
