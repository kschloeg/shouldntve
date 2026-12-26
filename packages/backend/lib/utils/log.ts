import { format } from 'util';

/**
 * One JSON object per line, so CloudWatch can filter on any field, e.g.
 * { $.event = "login.*" }. Never pass codes, tokens or secrets.
 */
type Fields = Record<string, unknown>;

// A Lambda instance serves one request at a time.
let requestId: string | undefined;

/** Where lines go. stdout avoids Lambda's text prefix, which isn't JSON. */
export const sink = {
  write: (line: string) => void process.stdout.write(line),
};

function write(level: string, event: string, message: string, fields: Fields) {
  const line = { level, event, message, requestId, ...fields };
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

/** Logs `<flow>.start` and `<flow>.end` around every invocation. */
export function withLogging<A extends unknown[], R>(
  flow: string,
  handler: (...args: A) => R
) {
  return async (...args: A): Promise<Awaited<R>> => {
    const [event, context] = args as any[];
    requestId = context?.awsRequestId ?? event?.requestContext?.requestId;
    const started = Date.now();
    const release = captureConsole(flow);
    log.info(`${flow}.start`, 'Request started', {
      method: event?.httpMethod,
      path: event?.path,
    });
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
