import { log, withLogging } from '../utils/log';
import { SESClient, SendEmailCommand } from '@aws-sdk/client-ses';
import {
  DynamoDBClient,
  PutItemCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import * as crypto from 'crypto';
import { getRequestOrigin, corsHeadersFromOrigin } from '../utils/cors';
import {
  OTP_TTL_SECONDS,
  challengeKey,
  generateOtp,
  hashOtp,
  ignoredAddressesKey,
  normalizeEmail,
} from '../utils/otp';
import { getSecret } from '../utils/secrets';
import { verifyTurnstile } from '../utils/turnstile';
import { isAdmin } from '../utils/admins';
import { envLimit } from '../utils/envLimit';

const ddb = new DynamoDBClient({});
const ses = new SESClient({});

// Per email address. Together with the per-challenge attempt limit these cap
// how many codes can be guessed, and how much mail one address can receive.
const SEND_COOLDOWN_SECONDS = 60;
const MAX_SENDS_PER_HOUR = 5;
const MAX_SENDS_PER_DAY = 10;

const tableName = process.env.TABLE_NAME_OTPS;
const otpSecretArn = process.env.OTP_SECRET_ARN;
const sesFromAddress = process.env.SES_FROM_ADDRESS;
// Comma-separated. Empty means anyone can sign in.
const allowedEmails = (process.env.AUTH_ALLOWED_EMAILS || '')
  .split(',')
  .map((e) => e.trim().toLowerCase())
  .filter(Boolean);

function isConditionFailure(err: unknown) {
  return (err as Error)?.name === 'ConditionalCheckFailedException';
}

async function countSend(
  email: string,
  window: string,
  max: number,
  expiresAt: number
) {
  await ddb.send(
    new UpdateItemCommand({
      TableName: tableName,
      Key: { PK: { S: `EMAIL#${email}` }, SK: { S: `SEND#${window}` } },
      UpdateExpression: 'ADD #s :one SET #e = :exp',
      ConditionExpression: 'attribute_not_exists(#s) OR #s < :max',
      ExpressionAttributeNames: { '#s': 'sends', '#e': 'expiresAt' },
      ExpressionAttributeValues: {
        ':one': { N: '1' },
        ':max': { N: String(max) },
        ':exp': { N: String(expiresAt) },
      },
    })
  );
}

/**
 * Atomically claim one send for this address. Returns the limit that was hit, or null.
 * Every check is a conditional write, so parallel requests can't slip past.
 */
async function claimSend(email: string, now: number) {
  const iso = new Date(now * 1000).toISOString();
  let cap = { cap: 'cooldown', limit: 1, windowSeconds: SEND_COOLDOWN_SECONDS };
  try {
    await ddb.send(
      new PutItemCommand({
        TableName: tableName,
        Item: {
          PK: { S: `EMAIL#${email}` },
          SK: { S: 'SEND#COOLDOWN' },
          expiresAt: { N: String(now + SEND_COOLDOWN_SECONDS) },
        },
        ConditionExpression: 'attribute_not_exists(PK) OR #e <= :now',
        ExpressionAttributeNames: { '#e': 'expiresAt' },
        ExpressionAttributeValues: { ':now': { N: String(now) } },
      })
    );
    cap = { cap: 'per_hour', limit: MAX_SENDS_PER_HOUR, windowSeconds: 3600 };
    await countSend(
      email,
      `HOUR#${iso.slice(0, 13)}`,
      MAX_SENDS_PER_HOUR,
      now + 3600
    );
    cap = { cap: 'per_day', limit: MAX_SENDS_PER_DAY, windowSeconds: 86400 };
    await countSend(
      email,
      `DAY#${iso.slice(0, 10)}`,
      MAX_SENDS_PER_DAY,
      now + 86400
    );
    return null;
  } catch (err) {
    if (isConditionFailure(err)) return cap;
    throw err;
  }
}

// The day's addresses share one item, so keep well under its 400 KB limit.
const ignoredAddressLimit = () =>
  Math.min(
    envLimit('MAX_FAILED_OR_IGNORED_UNIQUE_LOGIN_EMAILS_PER_DAY', 50),
    1000
  );

/**
 * Caps how many different addresses can be sent codes that go unused each UTC
 * day. Signing in frees the address's place, so mostly junk uses it up. An
 * address already counted stays allowed, and ADMIN_EMAILS are exempt so a
 * flood can't lock them out.
 */
async function claimIgnoredAddress(email: string, now: number) {
  if (isAdmin(email)) return true;
  const max = ignoredAddressLimit();
  if (max === 0) return false;
  try {
    await ddb.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: ignoredAddressesKey(now),
        UpdateExpression: 'ADD #a :new SET #e = :exp',
        ConditionExpression:
          'attribute_not_exists(#a) OR contains(#a, :email) OR size(#a) < :max',
        ExpressionAttributeNames: { '#a': 'addresses', '#e': 'expiresAt' },
        ExpressionAttributeValues: {
          ':new': { SS: [email] },
          ':email': { S: email },
          ':max': { N: String(max) },
          ':exp': { N: String(now + 2 * 86400) },
        },
      })
    );
    return true;
  } catch (err) {
    if (isConditionFailure(err)) return false;
    throw err;
  }
}

const handle = async (event: {
  body: string;
  headers?: Record<string, string>;
  requestContext?: { identity?: { sourceIp?: string } };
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

  let email: string | null;
  let turnstileToken: unknown;
  let attempted: unknown;
  try {
    const body = JSON.parse(event.body);
    email = normalizeEmail(body?.email);
    turnstileToken = body?.turnstileToken;
    attempted = body?.email;
  } catch {
    log.warn('login.request.invalid', 'Body is not JSON');
    return reply(400, 'Invalid JSON');
  }
  if (!email) {
    log.warn('login.request.invalid', 'Missing or invalid email', {
      email: String(attempted ?? '').slice(0, 254),
    });
    return reply(400, 'Missing or invalid email');
  }

  if (!sesFromAddress) {
    log.error('login.request.config_error', 'SES_FROM_ADDRESS not configured');
    return reply(500, 'Email provider not configured');
  }

  // Checked before any limit is counted, so a script can't use up the sends
  // for someone else's address. Off when no secret is configured.
  const turnstileSecret = process.env.TURNSTILE_SECRET_KEY;
  if (turnstileSecret) {
    try {
      const human = await verifyTurnstile(
        turnstileSecret,
        turnstileToken,
        event.requestContext?.identity?.sourceIp
      );
      if (!human) {
        log.warn('login.request.turnstile.rejected', 'Bot check failed', {
          email,
          hadToken: !!turnstileToken,
        });
        return reply(403, 'Verification failed, please try again');
      }
      log.info('login.request.turnstile.passed', 'Bot check passed', { email });
    } catch (err) {
      log.error('login.request.turnstile.unavailable', 'Bot check unavailable', {
        email,
        error: err,
      });
      return reply(503, 'Verification unavailable, please try again');
    }
  }

  try {
    const secret = await getSecret(otpSecretArn, 'otp');
    const now = Math.floor(Date.now() / 1000);

    // Limits apply before the allowlist so both kinds of address look alike.
    log.info('login.request.cap_check', 'Checking send limits', { email });
    const hit = await claimSend(email, now);
    if (hit) {
      log.warn('login.request.cap_check.rejected', 'Address limit reached', {
        email,
        ...hit,
      });
      return reply(429, 'Too many requests');
    }

    const challengeId = crypto.randomUUID();
    const success = { status: 'ok', challengeId };

    // Same response as success, so the allowlist can't be probed.
    if (allowedEmails.length > 0 && !allowedEmails.includes(email)) {
      log.warn('login.request.ignored', 'Not in AUTH_ALLOWED_EMAILS', {
        email,
      });
      return reply(200, success);
    }

    // After the per-address limits, so refused requests aren't counted.
    const cap = {
      email,
      cap: 'failed_or_ignored_addresses_per_day',
      limit: ignoredAddressLimit(),
      admin: isAdmin(email),
    };
    if (!(await claimIgnoredAddress(email, now))) {
      log.warn(
        'login.request.cap_check.rejected',
        'MAX_FAILED_OR_IGNORED_UNIQUE_LOGIN_EMAILS_PER_DAY reached',
        cap
      );
      return reply(429, 'No more login codes today, try again tomorrow');
    }
    log.info('login.request.cap_check.passed', 'Within send limits', cap);

    const code = generateOtp();
    await ddb.send(
      new PutItemCommand({
        TableName: tableName,
        Item: {
          ...challengeKey(challengeId),
          email: { S: email },
          otpHash: { S: hashOtp(secret, challengeId, code) },
          attempts: { N: '0' },
          expiresAt: { N: String(now + OTP_TTL_SECONDS) },
        },
      })
    );

    try {
      const sent = await ses.send(
        new SendEmailCommand({
          Destination: { ToAddresses: [email] },
          Message: {
            Body: {
              Html: {
                Data: `<p>Your login code is: <strong>${code}</strong></p>`,
              },
              Text: { Data: `Your login code is: ${code}` },
            },
            Subject: { Data: 'Your shouldntve login code' },
          },
          Source: sesFromAddress,
        })
      );
      log.info('login.request.sent', 'Sent login code', {
        email,
        challengeId,
        messageId: sent.MessageId,
      });
    } catch (err) {
      log.error('login.request.send_failed', 'SES send failed', {
        email,
        error: err,
      });
      return reply(502, 'Email provider send failed');
    }

    return reply(200, success);
  } catch (err) {
    log.error('login.request.failed', 'Unexpected error', {
      email,
      error: err,
    });
    return reply(500, 'Internal server error');
  }
};

export const handler = withLogging('login.request', handle);
