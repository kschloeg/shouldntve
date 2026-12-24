import * as jwt from 'jsonwebtoken';
import { APIGatewayProxyResult } from 'aws-lambda';
import { corsHeadersFromOrigin, isForeignOrigin } from './cors';
import { getSecret } from './secrets';

const jwtSecretArn = process.env.JWT_SECRET_ARN;

export function parseCookies(cookieHeader?: string) {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  cookieHeader.split(';').forEach((c) => {
    const [k, ...v] = c.split('=');
    out[k.trim()] = decodeURIComponent((v || []).join('=').trim());
  });
  return out;
}

export async function getSubjectFromHeaders(
  headers?: Record<string, string> | undefined
): Promise<string | null> {
  // Ignore the cookie on requests another site made the browser send.
  if (isForeignOrigin(headers)) return null;
  const cookieHeader = headers?.cookie || headers?.Cookie;
  try {
    const token = parseCookies(cookieHeader)['auth_token'];
    if (!token) return null;
    // No default secret: if it can't be loaded, nothing is authorized.
    const secret = await getSecret(jwtSecretArn, 'jwt');
    const payload = jwt.verify(token, secret, {
      algorithms: ['HS256'],
    }) as jwt.JwtPayload;
    return payload.sub || null;
  } catch (err) {
    console.error('auth: invalid token', err);
    return null;
  }
}

type AuthResult =
  | { authorized: true; subject: string }
  | { authorized: false; response: APIGatewayProxyResult };

/**
 * Verify authentication from request headers.
 * Returns the subject if authorized, or an unauthorized response if not.
 *
 * Usage:
 *   const auth = await requireAuth(event.headers, origin);
 *   if (!auth.authorized) return auth.response;
 *   // auth.subject is now available
 */
export async function requireAuth(
  headers: Record<string, string> | undefined,
  origin: string
): Promise<AuthResult> {
  const subject = await getSubjectFromHeaders(headers);
  if (!subject) {
    return {
      authorized: false,
      response: {
        statusCode: 401,
        headers: corsHeadersFromOrigin(origin, 'application/json'),
        body: JSON.stringify({ error: 'Unauthorized' }),
      },
    };
  }
  return { authorized: true, subject };
}
