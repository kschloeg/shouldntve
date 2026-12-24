/**
 * The only origin allowed to make credentialed requests. The caller's Origin
 * header is deliberately ignored: echoing it back would let any site in.
 */
export function getRequestOrigin(_headers?: Record<string, string>) {
  return process.env.FRONTEND_ORIGIN || 'https://shouldntve.com';
}

/**
 * True when a browser says the request came from another site. CORS stops that
 * site reading the response, but not sending the request with the cookie.
 */
export function isForeignOrigin(headers?: Record<string, string>) {
  const origin = headers?.origin || headers?.Origin;
  return !!origin && origin !== getRequestOrigin();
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
