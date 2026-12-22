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
});
