import { log } from './log';

const SITEVERIFY_URL =
  'https://challenges.cloudflare.com/turnstile/v0/siteverify';

/**
 * Ask Cloudflare whether a Turnstile token is genuine. Tokens work once and
 * expire after five minutes. Throws if Cloudflare can't be reached, so callers
 * fail closed.
 */
export async function verifyTurnstile(
  secret: string,
  token: unknown,
  remoteIp?: string
): Promise<boolean> {
  // 2048 is the longest token Turnstile issues.
  if (typeof token !== 'string' || !token || token.length > 2048) return false;

  const form = new URLSearchParams({ secret, response: token });
  if (remoteIp) form.set('remoteip', remoteIp);

  const res = await fetch(SITEVERIFY_URL, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`Turnstile siteverify returned ${res.status}`);

  const result = (await res.json()) as {
    success: boolean;
    'error-codes'?: string[];
  };
  if (!result.success) {
    log.warn('login.request.turnstile.errors', 'Turnstile rejected a token', {
      errorCodes: result['error-codes'],
    });
  }
  return result.success === true;
}
