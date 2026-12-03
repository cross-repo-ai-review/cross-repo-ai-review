import { redactDeep, scrubUrls } from './redact.js';
import { pino, type DestinationStream, type Logger, type LevelWithSilent } from 'pino';

// Credentials must never reach the logs (CLAUDE.md: logging rules).
const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-hub-signature-256"]',
  'res.headers["set-cookie"]',
  // Secrets and tokens, wherever a log call happens to carry them.
  'privateKey',
  'token',
  'password',
  '*.privateKey',
  '*.token',
  '*.password',
  '*.secret',
  'credential',
  '*.credential',
  'adminToken',
  '*.adminToken',
];

/** The standard error object, as a plain copy so that `redactDeep` walks it. */
function serializeError(error: Error): unknown {
  return redactDeep({ ...pino.stdSerializers.err(error) });
}

/** Writes to stdout unless given a stream (tests read what would have been logged). */
export function createLogger(level: LevelWithSilent, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: 'cross-repo-ai-review' },
      redact: { paths: REDACT_PATHS, censor: '[redacted]' },
      // Any key that says it holds a secret, at any depth, and credentials written into a URL.
      formatters: {
        log: (object) => redactDeep(object) as Record<string, unknown>,
      },
      // An error is turned into an object after the formatter has run, and its message often
      // carries the URL of a failed clone or request: clean it where it is made.
      serializers: {
        err: serializeError,
        error: serializeError,
      },
      // The message itself is a string the formatter never sees.
      hooks: {
        logMethod(args, method) {
          method.apply(
            this,
            args.map((a) => (typeof a === 'string' ? scrubUrls(a) : a)) as typeof args,
          );
        },
      },
    },
    destination,
  );
}
