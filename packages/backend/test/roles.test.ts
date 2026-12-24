import { beforeEach, expect, jest, test } from '@jest/globals';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as jwt from 'jsonwebtoken';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

Object.assign(process.env, {
  TABLE_NAME: 'users',
  USERS_TABLE: 'users',
  JWT_SECRET_ARN: 'jwt-arn',
  ADMIN_EMAILS: 'boss@example.com',
  SES_FROM_ADDRESS: 'test-value',
  ANTHROPIC_API_KEY: 'test-value',
  PEXELS_API_KEY: 'test-value',
  API_SPORTS_KEY: 'test-value',
});

jest.mock('uuid', () => ({ v4: () => 'test-id' }));

// The users table: email -> stored role (undefined for a new sign-up).
const users = new Map<string, string | undefined>();
let tableDown = false;

const db = jest
  .spyOn(DynamoDBClient.prototype, 'send')
  .mockImplementation((async (command: any) => {
    const { input } = command;
    if (tableDown) throw new Error('unavailable');
    const email = input.Key?.SK.S;
    if (command.constructor.name === 'GetItemCommand') {
      const role = users.get(email);
      return { Item: role && { role: { S: role } } };
    }
    if (input.ConditionExpression && !users.has(email)) {
      throw Object.assign(new Error('no such user'), {
        name: 'ConditionalCheckFailedException',
      });
    }
    const role = input.ExpressionAttributeValues?.[':role']?.S;
    if (role) users.set(email, role);
    return {};
  }) as any);
jest
  .spyOn(SecretsManagerClient.prototype, 'send')
  .mockImplementation((async () => ({
    SecretString: JSON.stringify({ jwt: 'jwt-secret' }),
  })) as any);
jest.spyOn(console, 'info').mockImplementation(() => {});
jest.spyOn(console, 'error').mockImplementation(() => {});

const { handler: setRole } = require('../lib/functions/putUserRole');
const { handler: postUsers } = require('../lib/functions/postUsers');
const { handler: whoami } = require('../lib/functions/getProtected');

const as = (sub: string) => ({
  cookie: `auth_token=${jwt.sign({ sub }, 'jwt-secret')}`,
});
const change = (by: string, email: string, role: string) =>
  setRole({ headers: as(by), body: JSON.stringify({ email, role }) });
const roleOf = async (email: string) =>
  JSON.parse((await whoami({ headers: as(email) })).body).role;

beforeEach(() => {
  users.clear();
  users.set('new@example.com', undefined);
  tableDown = false;
  db.mockClear();
});

test('sign-ups are guests and ADMIN_EMAILS are admins', async () => {
  expect(await roleOf('new@example.com')).toBe('guest');
  expect(await roleOf('boss@example.com')).toBe('admin');
});

test('only admins change roles, and it applies at once', async () => {
  const self = await change('new@example.com', 'new@example.com', 'admin');
  expect(self.statusCode).toBe(403);

  const promoted = await change('boss@example.com', 'new@example.com', 'admin');
  expect(promoted.statusCode).toBe(200);
  expect(await roleOf('new@example.com')).toBe('admin');

  // An appointed admin has the same powers, until demoted.
  users.set('third@example.com', 'member');
  const byNew = () =>
    change('new@example.com', 'third@example.com', 'blocked');
  expect((await byNew()).statusCode).toBe(200);
  await change('boss@example.com', 'new@example.com', 'member');
  expect((await byNew()).statusCode).toBe(403);
});

test.each([
  ['an unknown role', 'new@example.com', 'owner', 400],
  ['your own role', 'boss@example.com', 'guest', 400],
  ['a user who never signed in', 'nobody@example.com', 'member', 404],
])('refuses %s', async (_name, email, role, status) => {
  expect((await change('boss@example.com', email, role)).statusCode).toBe(
    status
  );
});

test('an admin from ADMIN_EMAILS cannot be demoted', async () => {
  users.set('second@example.com', 'admin');
  const res = await change('second@example.com', 'boss@example.com', 'blocked');
  expect(res.statusCode).toBe(400);
});

test('a blocked user can do nothing, including edit their profile', async () => {
  users.set('new@example.com', 'blocked');
  const res = await postUsers({
    headers: as('new@example.com'),
    body: '{"email":"new@example.com","firstName":"A","lastName":"B"}',
  });
  expect(res.statusCode).toBe(403);
});

test('saving a profile does not overwrite the role', async () => {
  users.set('new@example.com', 'member');
  await postUsers({
    headers: as('new@example.com'),
    body: '{"email":"new@example.com","firstName":"A","lastName":"B"}',
  });
  const write = db.mock.calls.at(-1)![0] as any;
  expect(write.constructor.name).toBe('UpdateItemCommand');
  expect(write.input.UpdateExpression).not.toContain('role');
});

test('access is refused if the role cannot be read', async () => {
  tableDown = true;
  const res = await change('new@example.com', 'x@example.com', 'member');
  expect(res.statusCode).toBe(500);
});

test('every Lambda that reads a login can also look up its role', () => {
  const Backend = require('../lib/backend-stack');
  const template = Template.fromStack(
    new Backend.BackendStack(new cdk.App(), 'RolesStack')
  );
  const behindLogin = Object.values<any>(
    template.findResources('AWS::Lambda::Function')
  )
    .map((fn) => fn.Properties.Environment?.Variables)
    .filter((env) => env?.JWT_SECRET_ARN);

  expect(behindLogin.length).toBeGreaterThan(10);
  for (const env of behindLogin) expect(env.USERS_TABLE).toBeDefined();
});
