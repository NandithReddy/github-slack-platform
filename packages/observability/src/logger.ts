import { pino } from 'pino';
import type { Logger, LoggerOptions, DestinationStream, LogFn } from 'pino';
import { redact, redactString, REDACT_PATHS, REDACTED } from './redact.js';

export type { Logger } from 'pino';

export interface CreateLoggerOptions {
  /** Service name stamped on every line (e.g. `gateway`, `worker-notify`). */
  service: string;
  level?: string;
  /** Correlates all lines for one request/event (ARCHITECTURE §8). */
  requestId?: string;
  /** Override the output stream (used in tests). */
  destination?: DestinationStream;
}

/**
 * Structured JSON logger with secret redaction applied at every layer:
 *   - `hooks.logMethod` redacts message strings and argument objects,
 *   - `formatters.log` deep-redacts the merged object,
 *   - pino's `redact` masks known secret paths.
 */
export function createLogger(options: CreateLoggerOptions): Logger {
  const base: LoggerOptions = {
    level: options.level ?? process.env['LOG_LEVEL'] ?? 'info',
    base: {
      service: options.service,
      ...(options.requestId ? { request_id: options.requestId } : {}),
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: [...REDACT_PATHS], censor: REDACTED },
    formatters: {
      level(label: string) {
        return { level: label };
      },
      log(object: Record<string, unknown>) {
        return redact(object);
      },
    },
    hooks: {
      logMethod(args: Parameters<LogFn>, method: LogFn): void {
        const safe = args.map((arg) =>
          typeof arg === 'string' ? redactString(arg) : redact(arg),
        ) as Parameters<LogFn>;
        method.apply(this, safe);
      },
    },
  };

  return options.destination ? pino(base, options.destination) : pino(base);
}
