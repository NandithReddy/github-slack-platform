import { describe, it, expect } from 'vitest';
import { handleGitHubWebhook } from '../src/handlers/github-webhook.js';
import { makeHarness, githubHeaders } from './helpers.js';

function prOpened(): Buffer {
  return Buffer.from(
    JSON.stringify({
      action: 'opened',
      pull_request: { number: 42 },
      repository: { full_name: 'acme/web' },
    }),
  );
}

function req(body: Buffer, headers: Record<string, string>) {
  return { method: 'POST', path: '/github/webhook', headers, rawBody: body } as const;
}

describe('handleGitHubWebhook', () => {
  it('accepts a signed webhook and enqueues one notification with a well-formed envelope', async () => {
    const { deps, enqueued } = makeHarness();
    const body = prOpened();
    const res = await handleGitHubWebhook(
      req(body, githubHeaders(body, 'pull_request', 'D1')),
      deps,
    );

    expect(res.status).toBe(200);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.priority).toBe('notification');
    const env = enqueued[0]?.envelope;
    expect(env?.source).toBe('github');
    expect(env?.type).toBe('pull_request.opened');
    expect(env?.resource_key).toBe('pr:acme/web#42');
    expect(env?.request_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('drops a duplicate delivery (same X-GitHub-Delivery)', async () => {
    const { deps, enqueued } = makeHarness();
    const body = prOpened();
    const headers = githubHeaders(body, 'pull_request', 'DUP');
    const first = await handleGitHubWebhook(req(body, headers), deps);
    const second = await handleGitHubWebhook(req(body, headers), deps);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(JSON.parse(second.body ?? '{}')).toEqual({ duplicate: true });
    expect(enqueued).toHaveLength(1);
  });

  it('handles ping without enqueueing', async () => {
    const { deps, enqueued } = makeHarness();
    const body = Buffer.from(JSON.stringify({ zen: 'Keep it simple' }));
    const res = await handleGitHubWebhook(req(body, githubHeaders(body, 'ping', 'P1')), deps);

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body ?? '{}')).toEqual({ pong: true });
    expect(enqueued).toHaveLength(0);
  });

  it('rejects a forged signature and does not enqueue', async () => {
    const { deps, enqueued } = makeHarness();
    const body = prOpened();
    const headers = {
      ...githubHeaders(body, 'pull_request', 'F1'),
      'x-hub-signature-256': 'sha256=deadbeef',
    };
    const res = await handleGitHubWebhook(req(body, headers), deps);

    expect(res.status).toBe(401);
    expect(enqueued).toHaveLength(0);
  });

  it('returns 500 when enqueue fails so GitHub redelivers', async () => {
    const { deps, enqueued } = makeHarness({ failEnqueue: true });
    const body = prOpened();
    const res = await handleGitHubWebhook(
      req(body, githubHeaders(body, 'pull_request', 'E1')),
      deps,
    );

    expect(res.status).toBe(500);
    expect(enqueued).toHaveLength(0);
  });
});
