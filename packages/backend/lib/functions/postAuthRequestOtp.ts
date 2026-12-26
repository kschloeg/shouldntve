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
 * Atomically claim one send for this address. Returns false if a limit is hit.
 * Every check is a conditional write, so parallel requests can't slip past.
 */
async function claimSend(email: string, now: number) {
  const iso = new Date(now * 1000).toISOString();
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
    await countSend(
      email,
      `HOUR#${iso.slice(0, 13)}`,
      MAX_SENDS_PER_HOUR,
      now + 3600
    );
    await countSend(
      email,
      `DAY#${iso.slice(0, 10)}`,
      MAX_SENDS_PER_DAY,
      now + 86400
    );
    return true;
  } catch (err) {
    if (isConditionFailure(err)) return false;
    throw err;
  }
}

/**
 * Caps how many different addresses can be sent codes that go unused each UTC
 * day. Signing in frees the address's place, so mostly junk uses it up. An
 * address already counted stays allowed, and ADMIN_EMAILS are exempt so a
 * flood can't lock them out.
 */
async function claimIgnoredAddress(email: string, now: number) {
  if (isAdmin(email)) return true;
  // The day's addresses share one item, so keep well under its 400 KB limit.
  const max = Math.min(
    envLimit('MAX_FAILED_OR_IGNORED_UNIQUE_LOGIN_EMAILS_PER_DAY', 50),
    1000
  );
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
    if (isConditionFailure(err)) {
      console.warn('Daily ignored address limit reached');
      return false;
    }
    throw err;
  }
}

export const handler = async (event: {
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
  try {
    const body = JSON.parse(event.body);
    email = normalizeEmail(body?.email);
    turnstileToken = body?.turnstileToken;
  } catch {
    return reply(400, 'Invalid JSON');
  }
  if (!email) return reply(400, 'Missing or invalid email');

  if (!sesFromAddress) {
    console.error('SES_FROM_ADDRESS not configured');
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
      if (!human) return reply(403, 'Verification failed, please try again');
    } catch (err) {
      console.error('Turnstile check unavailable', err);
      return reply(503, 'Verification unavailable, please try again');
    }
  }

  try {
    const secret = await getSecret(otpSecretArn, 'otp');
    const now = Math.floor(Date.now() / 1000);

    // Limits apply before the allowlist so both kinds of address look alike.
    if (!(await claimSend(email, now))) return reply(429, 'Too many requests');

    // After the per-address limits, so refused requests aren't counted.
    if (!(await claimIgnoredAddress(email, now))) {
      return reply(429, 'No more login codes today, try again tomorrow');
    }

    const challengeId = crypto.randomUUID();
    const success = { status: 'ok', challengeId };

    // Same response as success, so the allowlist can't be probed.
    if (allowedEmails.length > 0 && !allowedEmails.includes(email)) {
      return reply(200, success);
    }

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
      console.info('Sent login code', { messageId: sent.MessageId });
    } catch (err) {
      console.error('SES send failed', err);
      return reply(502, 'Email provider send failed');
    }

    return reply(200, success);
  } catch (err) {
    console.error('requestOtp failed', err);
    return reply(500, 'Internal server error');
  }
};
