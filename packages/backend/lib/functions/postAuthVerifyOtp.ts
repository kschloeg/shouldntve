import { log, withLogging } from '../utils/log';
import {
  DynamoDBClient,
  DeleteItemCommand,
  GetItemCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import * as crypto from 'crypto';
import * as jwt from 'jsonwebtoken';
import {
  getRequestOrigin,
  corsHeadersFromOrigin,
  isForeignOrigin,
} from '../utils/cors';
import {
  MAX_ATTEMPTS,
  OTP_LENGTH,
  challengeKey,
  hashOtp,
  ignoredAddressesKey,
} from '../utils/otp';
import { getSecret } from '../utils/secrets';
import { isAdmin } from '../utils/admins';
import { envLimit } from '../utils/envLimit';

const ddb = new DynamoDBClient({});

const tableName = process.env.TABLE_NAME_OTPS;
const usersTable = process.env.USERS_TABLE;
const otpSecretArn = process.env.OTP_SECRET_ARN;
const jwtSecretArn = process.env.JWT_SECRET_ARN;

const SESSION_SECONDS = 4 * 60 * 60;
const CHALLENGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE = new RegExp(`^\\d{${OTP_LENGTH}}$`);

function isConditionFailure(err: unknown) {
  return (err as Error)?.name === 'ConditionalCheckFailedException';
}

/**
 * Count this attempt before looking at the code. The condition and increment
 * are one write, so parallel guesses can't exceed MAX_ATTEMPTS. Returns null
 * if the challenge is unknown, expired or used up.
 */
async function takeAttempt(challengeId: string) {
  try {
    const res = await ddb.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: challengeKey(challengeId),
        UpdateExpression: 'ADD #a :one',
        ConditionExpression:
          'attribute_exists(PK) AND #a < :max AND #e > :now',
        ExpressionAttributeNames: { '#a': 'attempts', '#e': 'expiresAt' },
        ExpressionAttributeValues: {
          ':one': { N: '1' },
          ':max': { N: String(MAX_ATTEMPTS) },
          ':now': { N: String(Math.floor(Date.now() / 1000)) },
        },
        ReturnValues: 'ALL_NEW',
      })
    );
    const email = res.Attributes?.email?.S;
    const otpHash = res.Attributes?.otpHash?.S;
    const attempt = Number(res.Attributes?.attempts?.N);
    return email && otpHash ? { email, otpHash, attempt } : null;
  } catch (err) {
    if (isConditionFailure(err)) return null;
    throw err;
  }
}

/** Delete the challenge. Only one of several parallel callers gets true. */
async function consume(challengeId: string) {
  try {
    await ddb.send(
      new DeleteItemCommand({
        TableName: tableName,
        Key: challengeKey(challengeId),
        ConditionExpression: 'attribute_exists(PK)',
      })
    );
    return true;
  } catch (err) {
    if (isConditionFailure(err)) return false;
    throw err;
  }
}

/**
 * A first sign-in creates an account, and only so many are allowed each (UTC)
 * month. Existing users and ADMIN_EMAILS are never turned away.
 */
async function maySignIn(email: string) {
  const event = 'login.verify.cap_check';
  const passed = (reason: string) => {
    log.info(`${event}.passed`, 'May sign in', { email, reason });
    return true;
  };
  log.info(event, 'Checking new account limit', { email });
  if (!usersTable) return passed('no_users_table');
  if (isAdmin(email)) return passed('admin');
  const existing = await ddb.send(
    new GetItemCommand({
      TableName: usersTable,
      Key: { PK: { S: 'USER' }, SK: { S: email } },
      ConsistentRead: true,
    })
  );
  if (existing.Item) return passed('existing_account');

  const max = envLimit('MAX_NEW_ACCOUNTS_PER_MONTH', 50);
  const refused = () => {
    log.warn(`${event}.rejected`, 'MAX_NEW_ACCOUNTS_PER_MONTH reached', {
      email,
      cap: 'new_accounts_per_month',
      limit: max,
    });
    return false;
  };
  if (max === 0) return refused();
  try {
    await ddb.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: {
          PK: { S: `ACCOUNTS#${new Date().toISOString().slice(0, 7)}` },
          SK: { S: 'NEW' },
        },
        UpdateExpression: 'ADD #u :one SET #e = :exp',
        ConditionExpression: 'attribute_not_exists(#u) OR #u < :max',
        ExpressionAttributeNames: { '#u': 'used', '#e': 'expiresAt' },
        ExpressionAttributeValues: {
          ':one': { N: '1' },
          ':max': { N: String(max) },
          ':exp': { N: String(Math.floor(Date.now() / 1000) + 40 * 86400) },
        },
      })
    );
    return passed('new_account');
  } catch (err) {
    if (isConditionFailure(err)) return refused();
    throw err;
  }
}

/** Signing in gives back the address's place in today's ignored-code limit. */
async function forgetIgnored(email: string) {
  try {
    await ddb.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: ignoredAddressesKey(Math.floor(Date.now() / 1000)),
        UpdateExpression: 'DELETE #a :used',
        // Without this, an absent day would get an item that never expires.
        ConditionExpression: 'contains(#a, :email)',
        ExpressionAttributeNames: { '#a': 'addresses' },
        ExpressionAttributeValues: {
          ':used': { SS: [email] },
          ':email': { S: email },
        },
      })
    );
  } catch (err) {
    // Not worth failing a good login over.
    if (!isConditionFailure(err)) {
      log.error('login.verify.ignored_release_failed', 'Slot not freed', {
        email,
        error: err,
      });
    }
  }
}

async function recordLogin(email: string) {
  if (!usersTable) return;
  try {
    await ddb.send(
      new UpdateItemCommand({
        TableName: usersTable,
        Key: { PK: { S: 'USER' }, SK: { S: email } },
        UpdateExpression:
          'SET #m = if_not_exists(#m, :email), lastLoginAt = :now, #n = if_not_exists(#n, :zero) + :one',
        ExpressionAttributeNames: { '#m': 'email', '#n': 'numberOfLogins' },
        ExpressionAttributeValues: {
          ':email': { S: email },
          ':now': { N: String(Math.floor(Date.now() / 1000)) },
          ':zero': { N: '0' },
          ':one': { N: '1' },
        },
      })
    );
  } catch (err) {
    log.error('login.verify.record_failed', 'Failed to record login', {
      email,
      error: err,
    });
  }
}

const handle = async (event: {
  body: string;
  headers?: Record<string, string>;
}) => {
  if (!tableName) throw new Error('Missing TABLE_NAME_OTPS');

  const origin = getRequestOrigin(event.headers);
  const reply = (statusCode: number, body: string | object) => ({
    statusCode,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: corsHeadersFromOrigin(
      origin,
      typeof body === 'string' ? 'text/plain' : 'application/json'
    ),
  });

  // Stops another site signing the visitor in to an account it controls.
  if (isForeignOrigin(event.headers)) {
    log.warn('login.verify.rejected', 'Login refused', {
      reason: 'foreign_origin',
    });
    return reply(403, 'Forbidden');
  }

  let body: { challengeId?: unknown; code?: unknown };
  try {
    body = JSON.parse(event.body) || {};
  } catch {
    log.warn('login.verify.invalid', 'Body is not JSON');
    return reply(400, 'Invalid JSON');
  }
  const { challengeId, code } = body;
  const rejected = (reason: string, fields = {}) =>
    log.warn('login.verify.rejected', 'Login refused', {
      reason,
      challengeId,
      ...fields,
    });
  if (
    typeof challengeId !== 'string' ||
    !CHALLENGE_ID.test(challengeId) ||
    typeof code !== 'string' ||
    !CODE.test(code)
  ) {
    log.warn('login.verify.invalid', 'Missing or invalid challengeId or code');
    return reply(400, 'Missing or invalid challengeId or code');
  }

  try {
    // Load both secrets first, so an outage doesn't burn the user's code.
    const [otpSecret, jwtSecret] = await Promise.all([
      getSecret(otpSecretArn, 'otp'),
      getSecret(jwtSecretArn, 'jwt'),
    ]);

    log.info('login.verify.check', 'Checking code', { challengeId });
    const challenge = await takeAttempt(challengeId);
    if (!challenge) {
      rejected('unknown_expired_or_too_many_attempts');
      return reply(401, 'Invalid or expired code');
    }
    const { email } = challenge;

    const provided = Buffer.from(hashOtp(otpSecret, challengeId, code));
    const expected = Buffer.from(challenge.otpHash);
    if (
      provided.length !== expected.length ||
      !crypto.timingSafeEqual(provided, expected)
    ) {
      rejected('wrong_code', { email, attempt: challenge.attempt });
      return reply(401, 'Invalid or expired code');
    }

    if (!(await consume(challengeId))) {
      rejected('code_already_used', { email });
      return reply(401, 'Invalid or expired code');
    }

    // Checked only after the code is proven, so it reveals nothing about
    // which addresses already have accounts.
    if (!(await maySignIn(challenge.email))) {
      return reply(403, 'New sign-ups are closed for this month');
    }

    log.info('login.verify.matched', 'Code matched', { email });
    await forgetIgnored(challenge.email);
    await recordLogin(challenge.email);

    const token = jwt.sign({ sub: challenge.email }, jwtSecret, {
      expiresIn: SESSION_SECONDS,
    });
    log.info('login.verify.succeeded', 'Signed in', { email });
    const response = reply(200, { status: 'ok' });
    response.headers['Set-Cookie'] =
      `auth_token=${token}; HttpOnly; Secure; SameSite=None; Path=/; Max-Age=${SESSION_SECONDS}`;
    return response;
  } catch (err) {
    log.error('login.verify.failed', 'Unexpected error', { error: err });
    return reply(500, 'Internal server error');
  }
};

export const handler = withLogging('login.verify', handle);
