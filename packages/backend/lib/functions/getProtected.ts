import { withLogging } from '../utils/log';
import { getSubjectFromHeaders } from '../utils/authHelpers';
import { getRequestOrigin, corsHeadersFromOrigin } from '../utils/cors';
import { getRole } from '../utils/roles';

const handle = async (event: { headers?: Record<string, string> }) => {
  const headers = event.headers || {};
  const origin = getRequestOrigin(headers);

  const subject = await getSubjectFromHeaders(headers);
  if (!subject) {
    return {
      statusCode: 401,
      body: 'Missing auth_token',
      headers: corsHeadersFromOrigin(origin),
    };
  }

  return {
    statusCode: 200,
    body: JSON.stringify({ sub: subject, role: await getRole(subject) }),
    headers: { ...corsHeadersFromOrigin(origin, 'application/json') },
  };
};

export const handler = withLogging('session.check', handle);
