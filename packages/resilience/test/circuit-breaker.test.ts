import { describe, it, expect } from 'vitest';
import { createCircuitBreaker } from '../src/circuit-breaker.js';

function makeClock(start = 0): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

describe('createCircuitBreaker', () => {
  it('starts closed and allows requests', () => {
    const clock = makeClock();
    const b = createCircuitBreaker({ failureThreshold: 3, cooldownMs: 1000, now: clock.now });
    expect(b.state()).toBe('closed');
    expect(b.canRequest()).toBe(true);
  });

  it('opens after the failure threshold', () => {
    const clock = makeClock();
    const b = createCircuitBreaker({ failureThreshold: 3, cooldownMs: 1000, now: clock.now });
    b.onFailure();
    b.onFailure();
    expect(b.state()).toBe('closed');
    b.onFailure();
    expect(b.state()).toBe('open');
    expect(b.canRequest()).toBe(false);
  });

  it('a success resets the failure count while closed', () => {
    const clock = makeClock();
    const b = createCircuitBreaker({ failureThreshold: 3, cooldownMs: 1000, now: clock.now });
    b.onFailure();
    b.onFailure();
    b.onSuccess();
    b.onFailure();
    b.onFailure();
    expect(b.state()).toBe('closed'); // 2 failures, not 4
  });

  it('half-opens after the cooldown and admits exactly one trial', () => {
    const clock = makeClock();
    const b = createCircuitBreaker({ failureThreshold: 1, cooldownMs: 1000, now: clock.now });
    b.onFailure();
    expect(b.state()).toBe('open');
    expect(b.canRequest()).toBe(false);

    clock.advance(1000);
    expect(b.canRequest()).toBe(true); // first probe admitted
    expect(b.state()).toBe('half_open');
    expect(b.canRequest()).toBe(false); // no further trials until the probe resolves
  });

  it('closes when the half-open trial succeeds', () => {
    const clock = makeClock();
    const b = createCircuitBreaker({ failureThreshold: 1, cooldownMs: 1000, now: clock.now });
    b.onFailure();
    clock.advance(1000);
    b.canRequest();
    b.onSuccess();
    expect(b.state()).toBe('closed');
    expect(b.canRequest()).toBe(true);
  });

  it('reopens and restarts the cooldown when the half-open trial fails', () => {
    const clock = makeClock();
    const b = createCircuitBreaker({ failureThreshold: 1, cooldownMs: 1000, now: clock.now });
    b.onFailure();
    clock.advance(1000);
    b.canRequest(); // half_open
    b.onFailure();
    expect(b.state()).toBe('open');
    expect(b.canRequest()).toBe(false); // cooldown restarted
    clock.advance(1000);
    expect(b.canRequest()).toBe(true);
  });
});
