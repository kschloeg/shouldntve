import { format } from 'util';

/**
 * One JSON object per line, so CloudWatch can filter on any field, e.g.
 * { $.event = "login.*" }. Never pass codes, tokens or secrets.
 */
type Fields = Record<string, unknown>;

// Added to every line of the current request. A Lambda instance serves one
// request at a time.
let request: {
  requestId?: string;
  ip?: string;
  userAgent?: string;
  user?: string;
} = {};

/** Record who is signed in, once the login cookie has been verified. */
export function setLogUser(user: string) {
  request.user = user;
}

/** Where lines go. stdout avoids Lambda's text prefix, which isn't JSON. */
export const sink = {
  write: (line: string) => void process.stdout.write(line),
};

function write(level: string, event: string, message: string, fields: Fields) {
  const time = new Date().toISOString();
  const line = { time, level, event, message, ...request, ...fields };
  sink.write(
    JSON.stringify(line, (_key, value) =>
      value instanceof Error
        ? { name: value.name, message: value.message, stack: value.stack }
        : value
    ) + '\n'
  );
}

export const log = {
  info: (event: string, message: string, fields: Fields = {}) =>
    write('info', event, message, fields),
  warn: (event: string, message: string, fields: Fields = {}) =>
    write('warn', event, message, fields),
  error: (event: string, message: string, fields: Fields = {}) =>
    write('error', event, message, fields),
};

const METHODS = ['log', 'info', 'warn', 'error'] as const;
let depth = 0;
let originals: Pick<Console, (typeof METHODS)[number]>;

/** Plain console calls (ours or a library's) become JSON for this flow. */
function captureConsole(flow: string) {
  if (depth++ === 0) {
    originals = {
      log: console.log,
      info: console.info,
      warn: console.warn,
      error: console.error,
    };
    for (const method of METHODS) {
      const level = method === 'log' ? 'info' : method;
      console[method] = (...args: unknown[]) =>
        write(level, `${flow}.${level}`, format(...args), {});
    }
  }
  return () => {
    if (--depth === 0) Object.assign(console, originals);
  };
}

// An allowlist, so cookies and authorization headers can't slip in.
const LOGGED_HEADERS = [
  'accept',
  'accept-language',
  'cloudfront-viewer-country',
  'content-type',
  'host',
  'origin',
  'referer',
  'sec-fetch-site',
  'x-forwarded-for',
];

// Callers choose these values, so cap how much of each is kept.
const clip = (value: unknown) => String(value).slice(0, 500);

/** What a request looked like, for spotting attacks. */
function requestDetails(event: any) {
  const headers: Record<string, string> = {};
  let hasLoginCookie = false;
  for (const [name, value] of Object.entries(event?.headers ?? {})) {
    const key = name.toLowerCase();
    if (LOGGED_HEADERS.includes(key)) headers[key] = clip(value);
    if (key === 'cookie') hasLoginCookie = String(value).includes('auth_token=');
  }
  const query = event?.queryStringParameters;
  return {
    method: event?.httpMethod,
    path: event?.path && clip(event.path),
    query: query ? clip(JSON.stringify(query)) : undefined,
    bodyLength: event?.body?.length,
    headers,
    hasLoginCookie,
  };
}

/** Logs `<flow>.start` and `<flow>.end` around every invocation. */
export function withLogging<A extends unknown[], R>(
  flow: string,
  handler: (...args: A) => R
) {
  return async (...args: A): Promise<Awaited<R>> => {
    const [event, context] = args as any[];
    const identity = event?.requestContext?.identity;
    request = {
      requestId: context?.awsRequestId ?? event?.requestContext?.requestId,
      ip: identity?.sourceIp,
      userAgent: identity?.userAgent?.slice(0, 300),
    };
    const started = Date.now();
    const release = captureConsole(flow);
    log.info(`${flow}.start`, 'Request started', requestDetails(event));
    try {
      const result = await handler(...args);
      const statusCode = (result as { statusCode?: number })?.statusCode;
      const level = statusCode && statusCode >= 500 ? 'error' : 'info';
      log[level](`${flow}.end`, 'Request finished', {
        statusCode,
        durationMs: Date.now() - started,
      });
      return result;
    } catch (error) {
      log.error(`${flow}.end`, 'Request threw', {
        error,
        durationMs: Date.now() - started,
      });
      throw error;
    } finally {
      release();
    }
  };
}
