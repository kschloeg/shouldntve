import * as crypto from 'crypto';

export const OTP_LENGTH = 6;
export const OTP_TTL_SECONDS = 5 * 60;
export const MAX_ATTEMPTS = 5;

export function generateOtp() {
  return crypto
    .randomInt(0, 10 ** OTP_LENGTH)
    .toString()
    .padStart(OTP_LENGTH, '0');
}

// Binding the hash to the challenge makes it useless for any other challenge.
export function hashOtp(secret: string, challengeId: string, code: string) {
  return crypto
    .createHmac('sha256', secret)
    .update(`${challengeId}:${code}`)
    .digest('hex');
}

export function challengeKey(challengeId: string) {
  return { PK: { S: `CHALLENGE#${challengeId}` }, SK: { S: 'OTP' } };
}

/** Returns the normalized address, or null if it isn't one email address. */
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (email.length > 254) return null;
  return /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(email)
    ? email
    : null;
}

/** The addresses sent a code on this UTC day that haven't signed in with it. */
export function ignoredAddressesKey(nowSeconds: number) {
  const day = new Date(nowSeconds * 1000).toISOString().slice(0, 10);
  return { PK: { S: `SENDS#${day}` }, SK: { S: 'IGNORED' } };
}
