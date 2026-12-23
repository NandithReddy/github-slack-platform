/**
 * Per-downstream circuit breaker (phase 6, acceptance §5). In-process closed/open/half-open state
 * machine with an injected clock so transitions are unit-tested deterministically. One breaker per
 * downstream (e.g. "slack", "github") lives in each worker; while open, the backpressure gate
 * requeues work with a bounded delay instead of hammering the API.
 *
 * Transitions:
 *   closed  --(failureThreshold consecutive failures)-->  open
 *   open    --(cooldownMs elapsed, next canRequest)----->  half_open  (admits ONE trial)
 *   half_open --(trial succeeds)----------------------->  closed
 *   half_open --(trial fails)-------------------------->  open  (cooldown restarts)
 */
export type BreakerState = 'closed' | 'open' | 'half_open';

export interface CircuitBreakerOptions {
  /** Consecutive failures in `closed` that trip the breaker to `open`. */
  failureThreshold: number;
  /** Time the breaker stays `open` before admitting a half-open trial. */
  cooldownMs: number;
  /** Clock, injected for tests. */
  now: () => number;
}

export interface CircuitBreaker {
  /** Whether a request may proceed right now. Advances open→half_open when the cooldown elapses. */
  canRequest(): boolean;
  onSuccess(): void;
  onFailure(): void;
  state(): BreakerState;
}

export function createCircuitBreaker(opts: CircuitBreakerOptions): CircuitBreaker {
  let state: BreakerState = 'closed';
  let failures = 0;
  let openedAtMs = 0;
  // In half_open, one probe is admitted and held until it resolves.
  let probeInFlight = false;

  return {
    canRequest: () => {
      if (state === 'closed') return true;
      if (state === 'open') {
        if (opts.now() - openedAtMs >= opts.cooldownMs) {
          state = 'half_open';
          probeInFlight = true;
          return true;
        }
        return false;
      }
      // half_open: admit nothing further until the in-flight probe resolves.
      if (!probeInFlight) {
        probeInFlight = true;
        return true;
      }
      return false;
    },
    onSuccess: () => {
      state = 'closed';
      failures = 0;
      probeInFlight = false;
    },
    onFailure: () => {
      if (state === 'half_open') {
        state = 'open';
        openedAtMs = opts.now();
        probeInFlight = false;
        return;
      }
      failures += 1;
      if (failures >= opts.failureThreshold) {
        state = 'open';
        openedAtMs = opts.now();
      }
    },
    state: () => state,
  };
}
