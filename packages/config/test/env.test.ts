import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/env.js';

const base = {
  DATABASE_URL: 'postgres://ghsp:ghsp@localhost:5432/ghsp',
  REDIS_URL: 'redis://localhost:6379',
} satisfies NodeJS.ProcessEnv;

describe('loadConfig', () => {
  it('loads a valid local env and applies defaults', () => {
    const cfg = loadConfig({ ...base });
    expect(cfg.NODE_ENV).toBe('local');
    expect(cfg.LOG_LEVEL).toBe('info');
    expect(cfg.AWS_REGION).toBe('us-east-1');
    expect(cfg.S3_RAW_PAYLOAD_BUCKET).toBe('ghsp-raw-payloads');
    expect(cfg.isLocal).toBe(true);
    expect(cfg.isProd).toBe(false);
  });

  it('throws when required vars are missing', () => {
    expect(() => loadConfig({})).toThrow(/Invalid environment configuration/);
  });

  it('rejects an invalid enum value', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'nope' })).toThrow();
  });

  it('rejects a non-URL database url', () => {
    expect(() => loadConfig({ ...base, DATABASE_URL: 'not-a-url' })).toThrow();
  });

  it('requires secrets in production', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'prod' })).toThrow(/production secrets/);
  });

  it('accepts production when secrets are present', () => {
    const cfg = loadConfig({
      ...base,
      NODE_ENV: 'prod',
      SLACK_SIGNING_SECRET: 's',
      GITHUB_WEBHOOK_SECRET: 'w',
      GITHUB_APP_ID: '123',
      GITHUB_APP_PRIVATE_KEY: 'key',
    });
    expect(cfg.isProd).toBe(true);
  });

  it('returns a frozen object', () => {
    const cfg = loadConfig({ ...base });
    expect(Object.isFrozen(cfg)).toBe(true);
  });

  it('applies phase-6 resilience defaults', () => {
    const cfg = loadConfig({ ...base });
    expect(cfg.RL_CHANNEL_REFILL_PER_SEC).toBe(1);
    expect(cfg.TENANT_CONCURRENCY_CAP).toBe(8);
    expect(cfg.BREAKER_FAILURE_THRESHOLD).toBe(5);
    expect(cfg.COALESCE_WINDOW_MS).toBe(2000);
    expect(cfg.SCHEDULER_ENABLED).toBe(true);
  });

  it('coerces and overrides phase-6 tunables from strings', () => {
    const cfg = loadConfig({
      ...base,
      TENANT_CONCURRENCY_CAP: '16',
      BREAKER_COOLDOWN_MS: '20000',
      SCHEDULER_ENABLED: 'false',
    });
    expect(cfg.TENANT_CONCURRENCY_CAP).toBe(16);
    expect(cfg.BREAKER_COOLDOWN_MS).toBe(20000);
    expect(cfg.SCHEDULER_ENABLED).toBe(false);
  });
});
