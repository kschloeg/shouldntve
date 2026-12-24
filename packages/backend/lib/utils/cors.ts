/**
 * The only origin allowed to make credentialed requests. The caller's Origin
 * header is deliberately ignored: echoing it back would let any site in.
 */
export function getRequestOrigin(_headers?: Record<string, string>) {
  return process.env.FRONTEND_ORIGIN || 'https://shouldntve.com';
}

export function corsHeadersFromOrigin(
  origin: string,
  contentType = 'text/plain'
) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Content-Type': contentType,
  } as Record<string, string>;
}

export function preflightResponse(origin: string) {
  return {
    statusCode: 204,
    body: '',
    headers: corsHeadersFromOrigin(origin),
  };
}
