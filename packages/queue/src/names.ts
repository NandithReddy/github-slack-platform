/**
 * Priority queues (ARCHITECTURE §7, ADR 0003). Standard SQS queues by default — FIFO is reserved
 * for a named ordering invariant decided in phase 6, so nothing here hard-codes FIFO.
 */
export type Priority = 'interactive' | 'notification' | 'bulk';

export const PRIORITIES: readonly Priority[] = ['interactive', 'notification', 'bulk'] as const;

export function queueNameFor(priority: Priority): string {
  return `ghsp-${priority}`;
}

export function deadLetterNameFor(priority: Priority): string {
  return `ghsp-${priority}-dlq`;
}
