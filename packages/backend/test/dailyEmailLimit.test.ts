import { beforeEach, expect, jest, test } from '@jest/globals';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SESClient } from '@aws-sdk/client-ses';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

Object.assign(process.env, {
  TABLE_NAME_OTPS: 'otps',
  OTP_SECRET_ARN: 'otp-arn',
  SES_FROM_ADDRESS: 'from@example.com',
  ADMIN_EMAILS: 'boss@example.com',
  MAX_FAILED_OR_IGNORED_UNIQUE_LOGIN_EMAILS_PER_DAY: '2',
  JWT_SECRET_ARN: 'jwt-arn',
});

const days = new Map<string, Set<string>>();
const cooldowns = new Map<string, number>();

jest
  .spyOn(DynamoDBClient.prototype, 'send')
  .mockImplementation((async ({ input }: any) => {
    if (input.Item?.otpHash) challenge = input.Item;
    const key: string | undefined = input.Key?.PK.S;
    if (input.Item?.SK.S === 'SEND#COOLDOWN') {
      const address = input.Item.PK.S;
      if ((cooldowns.get(address) ?? 0) > Date.now()) {
        throw Object.assign(new Error('too soon'), {
          name: 'ConditionalCheckFailedException',
        });
      }
      cooldowns.set(address, Date.now() + 60_000);
    }
    if (key?.startsWith('CHALLENGE#') && input.UpdateExpression) {
      return { Attributes: challenge };
    }
    if (key?.startsWith('SENDS#') && input.UpdateExpression[0] === 'D') {
      days.get(key)?.delete(input.ExpressionAttributeValues[':email'].S);
    } else if (key?.startsWith('SENDS#')) {
      const seen = days.get(key) ?? new Set<string>();
      const values = input.ExpressionAttributeValues;
      if (!seen.has(values[':email'].S) && seen.size >= +values[':max'].N) {
        throw Object.assign(new Error('full'), {
          name: 'ConditionalCheckFailedException',
        });
      }
      days.set(key, seen.add(values[':email'].S));
    }
    return {};
  }) as any);
const ses = jest
  .spyOn(SESClient.prototype, 'send')
  .mockImplementation((async () => ({ MessageId: 'id' })) as any);
jest
  .spyOn(SecretsManagerClient.prototype, 'send')
  .mockImplementation((async () => ({
    SecretString: JSON.stringify({ otp: 'otp-secret', jwt: 'jwt-secret' }),
  })) as any);
jest.mock('uuid', () => ({ v4: () => 'test-id' }));
jest.mock('crypto', () => ({
  ...jest.requireActual<object>('crypto'),
  randomUUID: () => '00000000-0000-0000-0000-000000000000',
}));

let challenge: any;

jest.spyOn(console, 'info').mockImplementation(() => {});
jest.spyOn(console, 'warn').mockImplementation(() => {});
jest.useFakeTimers({ now: Date.UTC(2027, 0, 15) });

const { handler } = require('../lib/functions/postAuthRequestOtp');
const { sink } = require('../lib/utils/log');

const lines: any[] = [];
sink.write = (line: string) => void lines.push(JSON.parse(line));
const events = () => lines.map((line) => line.event);

const { handler: verify } = require('../lib/functions/postAuthVerifyOtp');

/** Signs in with the code from the last email. */
async function signIn() {
  const email = (ses.mock.calls.at(-1)![0] as any).input;
  const code = email.Message.Body.Text.Data.match(/\d{6}/)[0];
  const res = await verify({
    body: JSON.stringify({
      challengeId: '00000000-0000-0000-0000-000000000000',
      code,
    }),
  });
  return res.statusCode;
}

const request = async (email: string) =>
  (await handler({ body: JSON.stringify({ email }) })).statusCode;

beforeEach(() => {
  days.clear();
  cooldowns.clear();
  ses.mockClear();
  jest.setSystemTime(Date.UTC(2027, 0, 15));
});

// Past the one-minute wait between codes to one address.
const later = () => jest.advanceTimersByTime(61_000);

test('only so many addresses can leave codes unused each day', async () => {
  expect(await request('a@example.com')).toBe(200);
  expect(await request('b@example.com')).toBe(200);
  expect(await request('c@example.com')).toBe(429);
  expect(ses).toHaveBeenCalledTimes(2);

  // Addresses already counted today can ask again.
  later();
  expect(await request('a@example.com')).toBe(200);

  jest.setSystemTime(Date.UTC(2027, 0, 16));
  expect(await request('c@example.com')).toBe(200);
});

test('signing in frees the place', async () => {
  for (const email of ['a', 'b', 'c', 'd']) {
    expect(await request(`${email}@example.com`)).toBe(200);
    expect(await signIn()).toBe(200);
  }
});

test('a failed send or a wrong code keeps the place', async () => {
  ses.mockImplementationOnce((async () => {
    throw new Error('rejected');
  }) as any);
  jest.spyOn(console, 'error').mockImplementationOnce(() => {});
  expect(await request('a@example.com')).toBe(502);
  expect(await request('b@example.com')).toBe(200);
  const res = await verify({
    body: JSON.stringify({
      challengeId: '00000000-0000-0000-0000-000000000000',
      code: 'wrong',
    }),
  });
  expect(res.statusCode).not.toBe(200);
  expect(await request('c@example.com')).toBe(429);
});

test('admins can still get a code after the limit is reached', async () => {
  await request('a@example.com');
  await request('b@example.com');
  expect(await request('boss@example.com')).toBe(200);
  expect(ses).toHaveBeenCalledTimes(3);
});

test('the log follows a login from start to end', async () => {
  lines.length = 0;
  await request('a@example.com');
  await signIn();

  expect(events()).toEqual([
    'login.request.start',
    'login.request.cap_check',
    'login.request.cap_check.passed',
    'login.request.sent',
    'login.request.end',
    'login.verify.start',
    'login.verify.check',
    'login.verify.cap_check',
    'login.verify.cap_check.passed',
    'login.verify.matched',
    'login.verify.succeeded',
    'login.verify.end',
  ]);
  for (const line of lines) expect(line.message).toBeTruthy();

  // Neither the code nor the session token is ever written.
  const code = (ses.mock.calls.at(-1)![0] as any).input.Message.Body.Text.Data;
  const text = JSON.stringify(lines);
  expect(text).not.toContain(code.match(/\d{6}/)[0]);
  expect(text).not.toContain('auth_token');
});

test('a limit that is hit says which one', async () => {
  await request('a@example.com');
  lines.length = 0;
  await request('a@example.com');
  await request('b@example.com');
  await request('c@example.com');

  const rejected = lines.filter(
    (line) => line.event === 'login.request.cap_check.rejected'
  );
  expect(rejected).toEqual([
    expect.objectContaining({
      level: 'warn',
      email: 'a@example.com',
      cap: 'cooldown',
    }),
    expect.objectContaining({
      email: 'c@example.com',
      cap: 'failed_or_ignored_addresses_per_day',
      limit: 2,
    }),
  ]);
});
