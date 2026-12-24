import { beforeEach, expect, jest, test } from '@jest/globals';
import * as jwt from 'jsonwebtoken';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

Object.assign(process.env, {
  TABLE_NAME: 'psychic',
  JWT_SECRET_ARN: 'jwt-arn',
  FRONTEND_ORIGIN: 'https://app.example.com',
  ADMIN_EMAILS: 'admin@example.com',
  PSYCHIC_DAILY_LIMIT_PER_USER: '2',
  PSYCHIC_DAILY_LIMIT_TOTAL: '3',
  SPORTS_LAMBDA_ARN: 'sports-arn',
  USERS_TABLE: 'users',
});

// uuid ships as ES modules only, which Jest can't load.
jest.mock('uuid', () => ({ v4: () => 'new-id' }));

const compare = jest.fn(async () => ({
  matchedPictureId: 'one',
  confidenceScore: 90,
}));
jest.mock('../lib/psychic/services/predictionComparer', () => ({
  PredictionComparer: jest.fn(() => ({ comparePrediction: compare })),
}));

const prediction = {
  id: 'p',
  createdBy: 'owner@example.com',
  status: 'created',
  team1: 'A',
  team2: 'B',
  team1PictureId: 'one',
  picture1: { id: 'one' },
  picture2: { id: 'two' },
};

const docs = jest
  .spyOn(DynamoDBDocumentClient.prototype, 'send')
  .mockImplementation((async (command: any) =>
    command.constructor.name === 'QueryCommand'
      ? { Items: [prediction] }
      : { Item: prediction }) as any);

// Stored roles; admin@example.com is an admin through ADMIN_EMAILS.
const roles: Record<string, string> = {
  'owner@example.com': 'member',
  'other@example.com': 'member',
  'guest@example.com': 'guest',
};

// Role lookups, and quota counters applying the limit the way DynamoDB's condition would.
const used = new Map<string, number>();
jest
  .spyOn(DynamoDBClient.prototype, 'send')
  .mockImplementation((async (command: any) => {
    const { input } = command;
    const key = input.Key.SK.S;
    if (command.constructor.name === 'GetItemCommand') {
      return { Item: roles[key] && { role: { S: roles[key] } } };
    }
    const count = used.get(key) ?? 0;
    if (count >= Number(input.ExpressionAttributeValues[':max'].N)) {
      throw Object.assign(new Error('limit'), {
        name: 'ConditionalCheckFailedException',
      });
    }
    used.set(key, count + 1);
    return {};
  }) as any);
const invoke = jest
  .spyOn(LambdaClient.prototype, 'send')
  .mockImplementation((async () => ({})) as any);
jest
  .spyOn(SecretsManagerClient.prototype, 'send')
  .mockImplementation((async () => ({
    SecretString: JSON.stringify({ jwt: 'jwt-secret' }),
  })) as any);
jest.spyOn(console, 'log').mockImplementation(() => {});
jest.spyOn(console, 'error').mockImplementation(() => {});

const load = (path: string) => require(`../lib/${path}`).handler;
const get = load('psychic/functions/getPsychic');
const list = load('psychic/functions/getPsychicList');
const predict = load('psychic/functions/postPsychicPredict');
const reveal = load('psychic/functions/postPsychicReveal');
const remove = load('psychic/functions/deletePsychic');
const check = load('psychic/functions/postPsychicTest');
const sports = load('sports/functions/postSportsScoresTrigger');

const as = (sub: string, origin?: string) => ({
  cookie: `auth_token=${jwt.sign({ sub }, 'jwt-secret')}`,
  ...(origin && { origin }),
});
const owner = as('owner@example.com');
const other = as('other@example.com');
const admin = as('admin@example.com');

const byId = (headers: object) => ({
  headers,
  pathParameters: { predictionId: 'p' },
  queryStringParameters: { includePictures: 'true' },
});
const guess = (headers: object, text = 'a red barn') => ({
  headers,
  body: JSON.stringify({ predictionId: 'p', predictionText: text }),
});
const body = (res: { body: string }) => JSON.parse(res.body);
const commands = () => docs.mock.calls.map((c) => c[0].constructor.name);

beforeEach(() => {
  used.clear();
  docs.mockClear();
  compare.mockClear();
  invoke.mockClear();
});

test.each([
  ['reveal', reveal, { body: '{"predictionId":"p","winningTeam":"A"}' }],
  ['delete', remove, { pathParameters: { predictionId: 'p' } }],
  [
    'test',
    check,
    { pathParameters: { predictionId: 'p' }, body: '{"predictionText":"x"}' },
  ],
])('%s is limited to the creator and admins', async (_name, handler, event) => {
  const denied = await handler({ ...event, headers: other });
  expect(denied.statusCode).toBe(403);
  expect(commands()).toEqual(['GetCommand']);
  expect(compare).not.toHaveBeenCalled();

  for (const headers of [owner, admin]) {
    expect((await handler({ ...event, headers })).statusCode).toBe(200);
  }
});

test('a guest is refused, even on a prediction they created', async () => {
  const headers = as('guest@example.com');
  for (const handler of [get, list, predict, reveal, remove, check]) {
    expect((await handler({ ...guess(headers), ...byId(headers) })).statusCode)
      .toBe(403);
  }
  expect(docs).not.toHaveBeenCalled();
  expect(compare).not.toHaveBeenCalled();
});

test('only the creator can see hidden pictures', async () => {
  const mine = body(await get(byId(owner))).prediction;
  expect(mine.picture1).toBeDefined();
  expect(mine.canManage).toBe(true);

  const theirs = body(await get(byId(other))).prediction;
  expect(theirs.canManage).toBe(false);
  for (const field of ['picture1', 'picture2', 'team1PictureId', 'createdBy']) {
    expect(theirs[field]).toBeUndefined();
  }
});

test('the list is filtered to your own unless you are an admin', async () => {
  const query = () => (docs.mock.calls.at(-1)![0] as any).input;

  const res = await list({ headers: other });
  expect(query().FilterExpression).toBe('createdBy = :createdBy');
  expect(query().ExpressionAttributeValues[':createdBy']).toBe(
    'other@example.com'
  );
  expect(res.body).not.toContain('owner@example.com');

  await list({ headers: admin });
  expect(query().FilterExpression).toBeUndefined();
});

test('Claude calls are capped per user and in total, not for admins', async () => {
  const status = async (headers: object) =>
    (await predict(guess(headers))).statusCode;

  expect(await status(other)).toBe(200);
  expect(await status(other)).toBe(200);
  expect(await status(other)).toBe(429);
  expect(await status(owner)).toBe(200);
  expect(await status(owner)).toBe(429); // total of 3 is spent
  expect(await status(admin)).toBe(200);
  expect(compare).toHaveBeenCalledTimes(4);
});

test('oversized prediction text never reaches Claude', async () => {
  const res = await predict(guess(owner, 'x'.repeat(2001)));
  expect(res.statusCode).toBe(400);
  expect(compare).not.toHaveBeenCalled();
});

test('the sports email is admin only', async () => {
  expect((await sports({ headers: other })).statusCode).toBe(403);
  expect(invoke).not.toHaveBeenCalled();
  expect((await sports({ headers: admin })).statusCode).toBe(200);
});

test('a cookie sent from another site is ignored', async () => {
  const evil = as('admin@example.com', 'https://evil.example');
  expect((await sports({ headers: evil })).statusCode).toBe(401);
  expect((await remove(byId(evil))).statusCode).toBe(401);

  const ours = as('admin@example.com', 'https://app.example.com');
  expect((await sports({ headers: ours })).statusCode).toBe(200);
});
