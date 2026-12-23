/**
 * Durable scheduler (phase 6, acceptance §7). Replaces the phase-5 in-worker `setInterval` sweep.
 * Registered jobs (deploy-approval expiry; a GitHub delivery-recovery seam) run on a single instance
 * at a time: every tick is gated by an injected leader lock (Postgres `pg_try_advisory_lock`), so in
 * a multi-instance deployment only the lock holder runs due jobs.
 *
 * `runDue` is pure-ish and injected-clock driven for unit tests; `start`/`stop` drive it on a timer.
 */
export interface Job {
  name: string;
  intervalMs: number;
  fn: () => Promise<void>;
  lastRunMs: number;
}

/**
 * Leader gate: runs `work` only when this instance holds the lock, and reports whether it did. The
 * production implementation is `@ghsp/store`'s `withLeaderLock`; tests inject a fake.
 */
export type LeaderGate = (work: () => Promise<void>) => Promise<boolean>;

export interface Logger {
  info(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface SchedulerOptions {
  leaderLock: LeaderGate;
  now: () => number;
  logger: Logger;
}

export interface Scheduler {
  register(name: string, intervalMs: number, fn: () => Promise<void>): void;
  /** Run every job whose interval has elapsed, under the leader lock. Returns the names run. */
  runDue(nowMs: number): Promise<string[]>;
  start(tickMs: number): void;
  stop(): void;
}

export function createScheduler(opts: SchedulerOptions): Scheduler {
  const jobs = new Map<string, Job>();
  let timer: ReturnType<typeof setInterval> | undefined;

  const runDue = async (nowMs: number): Promise<string[]> => {
    const ran: string[] = [];
    const wasLeader = await opts.leaderLock(async () => {
      for (const job of jobs.values()) {
        if (nowMs - job.lastRunMs < job.intervalMs) continue;
        job.lastRunMs = nowMs;
        try {
          await job.fn();
          ran.push(job.name);
        } catch (err) {
          opts.logger.error({ job: job.name, err: String(err) }, 'scheduled job failed');
        }
      }
    });
    if (wasLeader && ran.length > 0) {
      opts.logger.info({ jobs: ran }, 'ran scheduled jobs');
    }
    return ran;
  };

  return {
    register: (name, intervalMs, fn) => {
      // lastRunMs seeded so a just-registered job is not treated as overdue on the first tick.
      jobs.set(name, { name, intervalMs, fn, lastRunMs: opts.now() });
    },
    runDue,
    start: (tickMs) => {
      if (timer) return;
      timer = setInterval(() => {
        void runDue(opts.now());
      }, tickMs);
      // Do not keep the process alive solely for the scheduler.
      if (typeof timer.unref === 'function') timer.unref();
    },
    stop: () => {
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
}
