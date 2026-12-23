/**
 * Liveness and readiness (phase 7, operate). Liveness is "the process is up"; readiness runs each
 * injected dependency check (Postgres / Redis / SQS reachable) and is only ok when all pass. A check
 * that throws counts as not-ready, never as a crash. Services expose these at `/healthz` and
 * `/readyz`; load balancers and orchestrators gate traffic on readiness.
 */
export type ReadinessCheck = () => Promise<boolean>;

export interface LivenessResult {
  ok: true;
}

export interface ReadinessResult {
  ok: boolean;
  checks: Record<string, boolean>;
}

export interface Health {
  liveness(): LivenessResult;
  readiness(): Promise<ReadinessResult>;
}

export function createHealth(checks: Record<string, ReadinessCheck>): Health {
  return {
    liveness: () => ({ ok: true }),
    readiness: async () => {
      const names = Object.keys(checks);
      const results = await Promise.all(
        names.map(async (name) => {
          try {
            return [name, await (checks[name] as ReadinessCheck)()] as const;
          } catch {
            return [name, false] as const;
          }
        }),
      );
      const map: Record<string, boolean> = {};
      for (const [name, ok] of results) map[name] = ok;
      return { ok: results.every(([, ok]) => ok), checks: map };
    },
  };
}
