/**
 * Secret redaction (ARCHITECTURE §6, §8: "no secrets in logs").
 *
 * Two layers:
 *  - key-based: any object key whose name looks secret is masked outright;
 *  - value-based: any string that matches a known token shape is masked, even
 *    if it appears in a non-secret field or inside a log message.
 */

export const REDACTED = '[REDACTED]';

const SECRET_KEY_PATTERN =
  /(authorization|cookie|secret|token|password|passwd|credential|signing_secret|private_key|client_secret|api[_-]?key|webhook_secret)/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /xox[bpars]-[A-Za-z0-9-]+/g, // Slack tokens
  /gh[opsu]_[A-Za-z0-9_]+/g, // GitHub tokens (ghp_/gho_/ghs_/ghu_)
  /github_pat_[A-Za-z0-9_]+/g, // GitHub fine-grained PATs
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /Bearer\s+[A-Za-z0-9._-]+/gi, // bearer tokens
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, // JWTs
];

/** Mask any secret-looking substrings inside a string. */
export function redactString(value: string): string {
  let out = value;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, REDACTED);
  }
  return out;
}

/** Deep-redact a value: mask secret-named keys and secret-shaped string values. */
export function redact<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (typeof value === 'string') {
    return redactString(value) as unknown as T;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return value;
  }
  const obj = value as object;
  if (seen.has(obj)) {
    return value;
  }
  seen.add(obj);

  if (Array.isArray(value)) {
    return value.map((item: unknown) => redact(item, seen)) as unknown as T;
  }

  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    result[key] = SECRET_KEY_PATTERN.test(key) ? REDACTED : redact(val, seen);
  }
  return result as T;
}

/** Secret-named paths handed to pino's own `redact` option as a second barrier. */
export const REDACT_PATHS: readonly string[] = [
  'authorization',
  'token',
  'password',
  'secret',
  'signing_secret',
  'private_key',
  'client_secret',
  'webhook_secret',
  'headers.authorization',
  'headers.cookie',
  '*.authorization',
  '*.token',
  '*.secret',
  '*.password',
];
