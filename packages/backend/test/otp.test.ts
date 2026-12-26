import { beforeEach, expect, jest, test } from '@jest/globals';
import * as jwt from 'jsonwebtoken';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SESClient } from '@aws-sdk/client-ses';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

Object.assign(process.env, {
  TABLE_NAME_OTPS: 'otps',
  OTP_SECRET_ARN: 'otp-arn',
  JWT_SECRET_ARN: 'jwt-arn',
  SES_FROM_ADDRESS: 'from@example.com',
  FRONTEND_ORIGIN: 'https://app.example.com',
  AUTH_ALLOWED_EMAILS: 'a@example.com',
});
delete process.env.USERS_TABLE;

// In-memory stand-in for the OTP table. Each command is applied in one step,
// as DynamoDB does, so condition checks behave the same under parallel calls.
const items = new Map<string, any>();
const mail: string[] = [];
let secretsDown = false;

function holds(condition: string | undefined, item: any, input: any) {
  if (!condition) return true;
  const name = (n: string) => input.ExpressionAttributeNames?.[n] ?? n;
  const clause = (c: string): boolean => {
    const fn = c.match(/^attribute_(not_)?exists\((.+)\)$/);
    if (fn) return (item?.[name(fn[2])] === undefined) === !!fn[1];
    // String sets, used to list the day's addresses.
    const has = c.match(/^contains\((\S+), (\S+)\)$/);
    if (has) {
      const wanted = input.ExpressionAttributeValues[has[2]].S;
      return !!item?.[name(has[1])]?.SS.includes(wanted);
    }
    const size = c.match(/^size\((\S+)\) < (\S+)$/);
    if (size) {
      const max = Number(input.ExpressionAttributeValues[size[2]].N);
      return (item?.[name(size[1])]?.SS.length ?? 0) < max;
    }
    const [, left, op, right] = c.match(/^(\S+) (<=|<|>) (\S+)$/)!;
    if (item?.[name(left)] === undefined) return false;
    const a = Number(item[name(left)].N);
    const b = Number(input.ExpressionAttributeValues[right].N);
    return op === '<' ? a < b : op === '<=' ? a <= b : a > b;
  };
  return condition.includes(' OR ')
    ? condition.split(' OR ').some(clause)
    : condition.split(' AND ').every(clause);
}

async function fakeDynamo(command: any) {
  const { input } = command;
  const type = command.constructor.name;
  const source = input.Item ?? input.Key;
  const key = `${source.PK.S}|${source.SK.S}`;
  const item = items.get(key);
  if (!holds(input.ConditionExpression, item, input)) {
    throw Object.assign(new Error('nope'), {
      name: 'ConditionalCheckFailedException',
    });
  }
  if (type === 'PutItemCommand') items.set(key, { ...input.Item });
  if (type === 'DeleteItemCommand') items.delete(key);
  if (type !== 'UpdateItemCommand') return {};

  const [, action, attr, value, set] = input.UpdateExpression.match(
    /^(ADD|DELETE) (\S+) (\S+)(?: SET (.+))?$/
  )!;
  const next = { ...(item ?? input.Key) };
  const field = input.ExpressionAttributeNames[attr];
  const operand = input.ExpressionAttributeValues[value];
  if (operand.SS) {
    const members = new Set<string>(next[field]?.SS);
    for (const member of operand.SS) {
      if (action === 'ADD') members.add(member);
      else members.delete(member);
    }
    next[field] = { SS: [...members] };
  } else {
    next[field] = {
      N: String(Number(next[field]?.N ?? 0) + Number(operand.N)),
    };
  }
  if (set) {
    const [n, v] = set.split(' = ');
    next[input.ExpressionAttributeNames[n]] = input.ExpressionAttributeValues[v];
  }
  items.set(key, next);
  return { Attributes: next };
}

jest
  .spyOn(DynamoDBClient.prototype, 'send')
  .mockImplementation(fakeDynamo as any);
jest.spyOn(SESClient.prototype, 'send').mockImplementation((async (c: any) => {
  mail.push(c.input.Message.Body.Text.Data.match(/\d{6}/)[0]);
  return {};
}) as any);
jest
  .spyOn(SecretsManagerClient.prototype, 'send')
  .mockImplementation((async (c: any) => {
    if (secretsDown) throw new Error('unavailable');
    const key = c.input.SecretId.split('-')[0];
    return { SecretString: JSON.stringify({ [key]: `${key}-secret` }) };
  }) as any);
jest.spyOn(console, 'info').mockImplementation(() => {});
jest.spyOn(console, 'error').mockImplementation(() => {});

let now = Date.UTC(2026, 0, 1);
jest.spyOn(Date, 'now').mockImplementation(() => now);

const { handler: request } = require('../lib/functions/postAuthRequestOtp');
const { handler: verify } = require('../lib/functions/postAuthVerifyOtp');

const ask = (email: unknown) => request({ body: JSON.stringify({ email }) });
const guess = (challengeId: string, code: string) =>
  verify({ body: JSON.stringify({ challengeId, code }) });
const wrong = (code: string) => (code === '000000' ? '111111' : '000000');

async function newChallenge() {
  const { challengeId } = JSON.parse((await ask('a@example.com')).body);
  return { id: challengeId as string, code: mail[mail.length - 1] };
}

beforeEach(() => {
  items.clear();
  mail.length = 0;
  now += 48 * 3600 * 1000;
});

// Runs first: secrets are cached after the first successful load.
test('a token signed with the old default secret is rejected', async () => {
  const { getSubjectFromHeaders } = require('../lib/utils/authHelpers');
  const cookie = `auth_token=${jwt.sign({ sub: 'x' }, 'dev_jwt_secret')}`;
  secretsDown = true;
  expect(await getSubjectFromHeaders({ cookie })).toBeNull();
  secretsDown = false;
  expect(await getSubjectFromHeaders({ cookie })).toBeNull();
});

test('the right code signs in once', async () => {
  const { id, code } = await newChallenge();
  const results = await Promise.all([guess(id, code), guess(id, code)]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 401]);
  const ok = results.find((r) => r.statusCode === 200)!;
  expect(ok.headers['Set-Cookie']).toContain('HttpOnly');
  expect(ok.body).not.toContain('token');
});

test('parallel guesses cannot exceed five attempts', async () => {
  const { id, code } = await newChallenge();
  await Promise.all(Array.from({ length: 50 }, () => guess(id, wrong(code))));
  expect(items.get(`CHALLENGE#${id}|OTP`).attempts.N).toBe('5');
  expect((await guess(id, code)).statusCode).toBe(401);
});

test('an expired code is rejected', async () => {
  const { id, code } = await newChallenge();
  now += 301 * 1000;
  expect((await guess(id, code)).statusCode).toBe(401);
});

test('a burst of requests sends one email', async () => {
  const results = await Promise.all(
    Array.from({ length: 20 }, () => ask('a@example.com'))
  );
  expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
  expect(mail).toHaveLength(1);
});

test('sends are capped per hour and per day', async () => {
  now = Date.UTC(2027, 0, 1);
  for (let hour = 0; hour < 3; hour++) {
    for (let i = 0; i < 8; i++) {
      await ask('a@example.com');
      now += 61 * 1000;
    }
    if (hour === 0) expect(mail).toHaveLength(5);
    now += 3600 * 1000;
  }
  expect(mail).toHaveLength(10);
});

test('an unlisted address looks the same but gets no mail', async () => {
  const first = await ask('stranger@example.com');
  expect(first.statusCode).toBe(200);
  expect(JSON.parse(first.body).challengeId).toBeTruthy();
  expect((await ask('stranger@example.com')).statusCode).toBe(429);
  expect(mail).toHaveLength(0);
});

test('with Turnstile on, a bad or missing token uses up no limits', async () => {
  process.env.TURNSTILE_SECRET_KEY = 'ts-secret';
  const siteverify = jest.spyOn(global, 'fetch');
  const answer = (success: boolean) =>
    siteverify.mockImplementation(
      async () => new Response(JSON.stringify({ success }))
    );
  const submit = (turnstileToken?: string) =>
    request({
      body: JSON.stringify({ email: 'a@example.com', turnstileToken }),
      requestContext: { identity: { sourceIp: '203.0.113.5' } },
    });

  try {
    expect((await submit()).statusCode).toBe(403);
    expect(siteverify).not.toHaveBeenCalled();

    answer(false);
    expect((await submit('forged')).statusCode).toBe(403);

    siteverify.mockImplementation(async () => {
      throw new Error('network down');
    });
    expect((await submit('token')).statusCode).toBe(503);
    expect(items.size).toBe(0);
    expect(mail).toHaveLength(0);

    answer(true);
    expect((await submit('token')).statusCode).toBe(200);
    expect(mail).toHaveLength(1);
    const form = siteverify.mock.calls.at(-1)![1]!.body as URLSearchParams;
    expect(Object.fromEntries(form)).toEqual({
      secret: 'ts-secret',
      response: 'token',
      remoteip: '203.0.113.5',
    });
  } finally {
    delete process.env.TURNSTILE_SECRET_KEY;
    siteverify.mockRestore();
  }
});

test('bad input is a 400, not a crash', async () => {
  for (const email of [5, 'nope', 'a@example.com, b@example.com', undefined]) {
    expect((await ask(email)).statusCode).toBe(400);
  }
  expect((await verify({ body: 'null' })).statusCode).toBe(400);
  expect((await guess('x', '123456')).statusCode).toBe(400);
});

test('another site cannot complete a sign-in', async () => {
  const { id, code } = await newChallenge();
  const res = await verify({
    body: JSON.stringify({ challengeId: id, code }),
    headers: { origin: 'https://evil.example' },
  });
  expect(res.statusCode).toBe(403);
  expect((await guess(id, code)).statusCode).toBe(200);
});

test('CORS never echoes the caller origin', async () => {
  const res = await verify({
    body: '{}',
    headers: { origin: 'https://evil.example' },
  });
  expect(res.headers['Access-Control-Allow-Origin']).toBe(
    'https://app.example.com'
  );
});
