import { describe, it, expect } from 'vitest';
import { performance } from 'node:perf_hooks';
import type { AddressInfo } from 'node:net';
import { createGatewayServer } from '../src/server.js';
import { makeHarness, githubHeaders } from './helpers.js';

async function start(deps: ReturnType<typeof makeHarness>['deps']) {
  const server = createGatewayServer(deps);
  const port = await new Promise<number>((resolve) => {
    server.listen(0, () => resolve((server.address() as AddressInfo).port));
  });
  return { server, port };
}

describe('gateway HTTP server', () => {
  it('serves a signed webhook end to end and acks < 500ms', async () => {
    const { deps, enqueued } = makeHarness();
    const { server, port } = await start(deps);
    try {
      const body = JSON.stringify({
        action: 'opened',
        pull_request: { number: 7 },
        repository: { full_name: 'a/b' },
      });
      const headers = githubHeaders(Buffer.from(body), 'pull_request', 'S1');
      const begin = performance.now();
      const res = await fetch(`http://127.0.0.1:${port}/github/webhook`, {
        method: 'POST',
        headers,
        body,
      });
      const ms = performance.now() - begin;

      expect(res.status).toBe(200);
      expect(ms).toBeLessThan(500);
      expect(enqueued).toHaveLength(1);
    } finally {
      server.close();
    }
  });

  it('rejects an unsupported content type', async () => {
    const { deps } = makeHarness();
    const { server, port } = await start(deps);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/github/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'x',
      });
      expect(res.status).toBe(415);
    } finally {
      server.close();
    }
  });

  it('answers the health check', async () => {
    const { deps } = makeHarness();
    const { server, port } = await start(deps);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(res.status).toBe(200);
    } finally {
      server.close();
    }
  });
});
