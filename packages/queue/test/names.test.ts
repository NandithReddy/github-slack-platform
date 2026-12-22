import { describe, it, expect } from 'vitest';
import { queueNameFor, deadLetterNameFor, PRIORITIES } from '../src/names.js';

describe('queue names', () => {
  it('maps each priority to its queue and dlq name', () => {
    expect(queueNameFor('interactive')).toBe('ghsp-interactive');
    expect(queueNameFor('notification')).toBe('ghsp-notification');
    expect(queueNameFor('bulk')).toBe('ghsp-bulk');
    expect(deadLetterNameFor('notification')).toBe('ghsp-notification-dlq');
  });

  it('exposes the three priorities', () => {
    expect(PRIORITIES).toEqual(['interactive', 'notification', 'bulk']);
  });
});
