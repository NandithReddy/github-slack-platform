import { describe, it, expect } from 'vitest';
import { createFakeRedis } from '@ghsp/redis';
import { createCoalescer } from '../src/coalescer.js';

describe('createCoalescer', () => {
  it('renders the first event for a resource', async () => {
    const c = createCoalescer(createFakeRedis(), { windowMs: 1000 });
    expect(await c.shouldRender('pr:1', 1)).toBe(true);
  });

  it('suppresses stale and duplicate versions within the window', async () => {
    const c = createCoalescer(createFakeRedis(), { windowMs: 1000 });
    expect(await c.shouldRender('pr:1', 5)).toBe(true);
    expect(await c.shouldRender('pr:1', 5)).toBe(false); // duplicate
    expect(await c.shouldRender('pr:1', 3)).toBe(false); // stale
  });

  it('renders a newer version within the window', async () => {
    const c = createCoalescer(createFakeRedis(), { windowMs: 1000 });
    expect(await c.shouldRender('pr:1', 5)).toBe(true);
    expect(await c.shouldRender('pr:1', 6)).toBe(true);
  });

  it('isolates resources', async () => {
    const c = createCoalescer(createFakeRedis(), { windowMs: 1000 });
    expect(await c.shouldRender('pr:1', 5)).toBe(true);
    expect(await c.shouldRender('pr:2', 1)).toBe(true);
  });

  it('renders afresh after the window expires', async () => {
    let t = 0;
    const c = createCoalescer(
      createFakeRedis(() => t),
      { windowMs: 1000 },
    );
    expect(await c.shouldRender('pr:1', 5)).toBe(true);
    t += 1001; // marker expired
    expect(await c.shouldRender('pr:1', 1)).toBe(true);
  });

  it('coalesces a burst to one render per newer version', async () => {
    const c = createCoalescer(createFakeRedis(), { windowMs: 10_000 });
    const versions = [1, 1, 2, 2, 2, 3, 2, 3, 4];
    const rendered: number[] = [];
    for (const v of versions) {
      if (await c.shouldRender('pr:9', v)) rendered.push(v);
    }
    expect(rendered).toEqual([1, 2, 3, 4]);
  });
});
