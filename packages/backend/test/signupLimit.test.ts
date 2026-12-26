import { beforeEach, expect, jest, test } from '@jest/globals';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

Object.assign(process.env, {
  TABLE_NAME_OTPS: 'otps',
  USERS_TABLE: 'users',
  OTP_SECRET_ARN: 'otp-arn',
  JWT_SECRET_ARN: 'jwt-arn',
  ADMIN_EMAILS: 'boss@example.com',
  MAX_NEW_ACCOUNTS_PER_MONTH: '2',
  SES_FROM_ADDRESS: 'test-value',
  ANTHROPIC_API_KEY: 'test-value',
  PEXELS_API_KEY: 'test-value',
  API_SPORTS_KEY: 'test-value',
});

jest.mock('uuid', () => ({ v4: () => 'test-id' }));

const users = new Set<string>();
const counts = new Map<string, number>();
let challengeFor = '';

jest
  .spyOn(DynamoDBClient.prototype, 'send')
  .mockImplementation((async (command: any) => {
    const { input } = command;
    const type = command.constructor.name;
    const pk: string = input.Key.PK.S;
    if (type === 'DeleteItemCommand') return {};
    if (input.TableName === 'users') {
      const email = input.Key.SK.S;
      if (type === 'GetItemCommand') return { Item: users.has(email) || undefined };
      users.add(email);
      return {};
    }
    if (pk.startsWith('ACCOUNTS#')) {
      const used = counts.get(pk) ?? 0;
      if (used >= Number(input.ExpressionAttributeValues[':max'].N)) {
        throw Object.assign(new Error('full'), {
          name: 'ConditionalCheckFailedException',
        });
      }
      counts.set(pk, used + 1);
      return {};
    }
    // Counting an attempt on the challenge.
    const hash = require('../lib/utils/otp').hashOtp(
      'otp-secret',
      pk.split('#')[1],
      '123456'
    );
    return {
      Attributes: { email: { S: challengeFor }, otpHash: { S: hash } },
    };
  }) as any);
jest
  .spyOn(SecretsManagerClient.prototype, 'send')
  .mockImplementation((async ({ input }: any) => {
    const key = input.SecretId.split('-')[0];
    return { SecretString: JSON.stringify({ [key]: `${key}-secret` }) };
  }) as any);
jest.spyOn(console, 'info').mockImplementation(() => {});

jest.useFakeTimers({ now: Date.UTC(2027, 0, 15) });

const { handler: verify } = require('../lib/functions/postAuthVerifyOtp');

async function signIn(email: string) {
  challengeFor = email;
  const res = await verify({
    body: JSON.stringify({
      challengeId: '00000000-0000-0000-0000-000000000000',
      code: '123456',
    }),
  });
  return res.statusCode;
}

beforeEach(() => {
  users.clear();
  counts.clear();
  jest.setSystemTime(Date.UTC(2027, 0, 15));
});

test('new accounts stop at the monthly limit and resume next month', async () => {
  expect(await signIn('a@example.com')).toBe(200);
  expect(await signIn('b@example.com')).toBe(200);
  expect(await signIn('c@example.com')).toBe(403);
  expect(users.has('c@example.com')).toBe(false);

  jest.setSystemTime(Date.UTC(2027, 1, 1));
  expect(await signIn('c@example.com')).toBe(200);
});

test('existing users and ADMIN_EMAILS are not limited', async () => {
  await signIn('a@example.com');
  await signIn('b@example.com');
  expect(await signIn('a@example.com')).toBe(200);
  expect(await signIn('boss@example.com')).toBe(200);
});

test('0 closes sign-ups', async () => {
  process.env.MAX_NEW_ACCOUNTS_PER_MONTH = '0';
  expect(await signIn('a@example.com')).toBe(403);
  process.env.MAX_NEW_ACCOUNTS_PER_MONTH = '2';
});

test('the whole API is throttled', () => {
  const Backend = require('../lib/backend-stack');
  const template = Template.fromStack(
    new Backend.BackendStack(new cdk.App(), 'LimitStack')
  );
  const [stage] = Object.values<any>(
    template.findResources('AWS::ApiGateway::Stage')
  );
  expect(stage.Properties.MethodSettings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        ResourcePath: '/*',
        ThrottlingRateLimit: 10,
      }),
    ])
  );
});
