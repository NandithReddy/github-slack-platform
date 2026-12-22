import { describe, it, expect } from 'vitest';
import { Writable } from 'node:stream';
import { redact, redactString, REDACTED } from '../src/redact.js';
import { createLogger } from '../src/logger.js';

describe('redact', () => {
  it('masks secret-named keys at any depth', () => {
    const out = redact({
      token: 'anything',
      nested: { authorization: 'Bearer abc', keep: 'ok' },
      list: [{ client_secret: 'x' }],
    });
    expect(out.token).toBe(REDACTED);
    expect(out.nested.authorization).toBe(REDACTED);
    expect(out.nested.keep).toBe('ok');
    expect(out.list[0]?.client_secret).toBe(REDACTED);
  });

  it('masks secret-shaped string values', () => {
    expect(redactString('token is ghp_abcDEF123456 here')).not.toContain('ghp_abcDEF123456');
    expect(redactString('xoxb-99-abcdef')).toContain(REDACTED);
  });
});

describe('createLogger', () => {
  it('never writes raw secrets to its output', () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });
    const log = createLogger({ service: 'test', destination: stream });

    log.info(
      { token: 'xoxb-super-secret', note: 'embedded ghp_SHOULDNOTAPPEAR token' },
      'message with ghp_alsoSecretValue inside',
    );

    const text = chunks.join('');
    expect(text).not.toContain('xoxb-super-secret');
    expect(text).not.toContain('ghp_SHOULDNOTAPPEAR');
    expect(text).not.toContain('ghp_alsoSecretValue');
    expect(text).toContain(REDACTED);
    expect(text).toContain('"service":"test"');
  });
});
