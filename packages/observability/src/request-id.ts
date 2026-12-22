import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * One id per inbound request/event, carried through queue and workers so a single
 * id traces a webhook to the Slack message it produced (ARCHITECTURE §8).
 */
const storage = new AsyncLocalStorage<string>();

export function newRequestId(): string {
  return randomUUID();
}

/** Run `fn` with `requestId` bound to the async context. */
export function runWithRequestId<T>(requestId: string, fn: () => T): T {
  return storage.run(requestId, fn);
}

/** The request id bound to the current async context, if any. */
export function getRequestId(): string | undefined {
  return storage.getStore();
}
