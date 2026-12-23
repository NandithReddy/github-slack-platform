import { describe, it, expect } from 'vitest';
import { createFakeRedis } from '../src/index.js';

describe('createFakeRedis', () => {
  it('sets and gets, and honors NX', async () => {
    const r = createFakeRedis();
    expect(await r.set('k', 'v')).toBe('OK');
    expect(await r.get('k')).toBe('v');
    expect(await r.set('k', 'w', { nx: true })).toBeNull();
    expect(await r.get('k')).toBe('v');
  });

  it('increments and decrements counters', async () => {
    const r = createFakeRedis();
    expect(await r.incr('c')).toBe(1);
    expect(await r.incr('c')).toBe(2);
    expect(await r.decr('c')).toBe(1);
  });

  it('expires keys against the injected clock', async () => {
    let t = 1000;
    const r = createFakeRedis(() => t);
    await r.set('k', 'v', { px: 500 });
    expect(await r.pttl('k')).toBe(500);
    t = 1499;
    expect(await r.get('k')).toBe('v');
    t = 1500;
    expect(await r.get('k')).toBeNull();
    expect(await r.pttl('k')).toBe(-2);
  });

  it('pexpire extends an existing key, no-op on a missing key', async () => {
    const t = 0;
    const r = createFakeRedis(() => t);
    await r.set('k', 'v');
    expect(await r.pttl('k')).toBe(-1);
    expect(await r.pexpire('k', 1000)).toBe(1);
    expect(await r.pexpire('missing', 1000)).toBe(0);
    expect(await r.pttl('k')).toBe(1000);
  });

  it('rejects eval (Lua not supported in the fake)', async () => {
    const r = createFakeRedis();
    await expect(r.eval('return 1', 0)).rejects.toThrow(/not supported/);
  });
});
