import { describe, it, expect } from 'vitest';
import { timed } from '../src/latency.js';
import { handleGitHubWebhook } from '../src/handlers/github-webhook.js';
import { makeHarness, githubHeaders } from './helpers.js';

describe('ack latency', () => {
  it('acknowledges a signed webhook in well under 500ms', async () => {
    const { deps } = makeHarness();
    const body = Buffer.from(
      JSON.stringify({
        action: 'opened',
        pull_request: { number: 1 },
        repository: { full_name: 'a/b' },
      }),
    );
    const { result, ms } = await timed(() =>
      handleGitHubWebhook(
        {
          method: 'POST',
          path: '/github/webhook',
          headers: githubHeaders(body, 'pull_request', 'L1'),
          rawBody: body,
        },
        deps,
      ),
    );
    expect(result.status).toBe(200);
    expect(ms).toBeLessThan(500);
  });
});
