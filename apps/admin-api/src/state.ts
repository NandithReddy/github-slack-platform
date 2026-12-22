import { createHmac, timingSafeEqual, randomUUID } from 'node:crypto';

/**
 * Signed, expiring install `state` (ADR 0005). `base64url(payload).hmac`, where the payload binds
 * the install to a tenant/purpose and carries a nonce + expiry. Verified and expiry-checked on
 * callback to prevent cross-tenant linking and replay.
 */
const DEFAULT_TTL_MS = 10 * 60 * 1000;

export function signState(
  secret: string,
  data: Record<string, unknown>,
  opts?: { ttlMs?: number; now?: number },
): string {
  const now = opts?.now ?? Date.now();
  const payload = { ...data, nonce: randomUUID(), exp: now + (opts?.ttlMs ?? DEFAULT_TTL_MS) };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${mac}`;
}

export function verifyState(
  secret: string,
  token: string,
  now: number = Date.now(),
): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const body = parts[0] as string;
  const mac = parts[1] as string;

  const expected = createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
  const exp = typeof payload['exp'] === 'number' ? payload['exp'] : 0;
  if (now > exp) return null;
  return payload;
}
