import { log, setLogUser } from './log';
import * as jwt from 'jsonwebtoken';
import { APIGatewayProxyResult } from 'aws-lambda';
import { corsHeadersFromOrigin, isForeignOrigin } from './cors';
import { getSecret } from './secrets';
import { Role, atLeast, getRole } from './roles';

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
    if (payload.sub) setLogUser(payload.sub);
    return payload.sub || null;
  } catch (err) {
    log.warn('auth.invalid_token', 'Login token rejected', { error: err });
    return null;
  }
}

type AuthResult =
  | { authorized: true; subject: string; role: Role }
  | { authorized: false; response: APIGatewayProxyResult };

/**
 * Verify who is calling and that their role is at least `minimum`.
 *
 * Usage:
 *   const auth = await requireRole(event.headers, origin, 'member');
 *   if (!auth.authorized) return auth.response;
 *   // auth.subject and auth.role are now available
 */
export async function requireRole(
  headers: Record<string, string> | undefined,
  origin: string,
  minimum: Role
): Promise<AuthResult> {
  const deny = (statusCode: number, error: string): AuthResult => ({
    authorized: false,
    response: {
      statusCode,
      headers: corsHeadersFromOrigin(origin, 'application/json'),
      body: JSON.stringify({ error }),
    },
  });

  const subject = await getSubjectFromHeaders(headers);
  if (!subject) {
    log.info('auth.rejected', 'Not signed in', { required: minimum });
    return deny(401, 'Unauthorized');
  }

  let role: Role;
  try {
    role = await getRole(subject);
  } catch (err) {
    log.error('auth.role_read_failed', 'Could not read role', {
      email: subject,
      error: err,
    });
    return deny(500, 'Internal server error');
  }
  if (!atLeast(role, minimum)) {
    log.warn('auth.rejected', 'Role too low', {
      email: subject,
      role,
      required: minimum,
    });
    return deny(403, 'Forbidden');
  }

  return { authorized: true, subject, role };
}
