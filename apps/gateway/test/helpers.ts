import { Writable } from 'node:stream';
import { createLogger } from '@ghsp/observability';
import type { Priority } from '@ghsp/queue';
import type { EventEnvelope } from '@ghsp/core';
import { signGitHub } from '../src/verify/github.js';
import { signSlack } from '../src/verify/slack.js';
import type { GatewayDeps } from '../src/deps.js';

export const SLACK_SECRET = 'slack-signing-secret';
export const GITHUB_SECRET = 'gh-webhook-secret';

export interface Enqueued {
  priority: Priority;
  envelope: EventEnvelope;
  inlineBody?: string | undefined;
}

export interface Harness {
  deps: GatewayDeps;
  enqueued: Enqueued[];
  seen: Set<string>;
}

export function makeHarness(opts?: { now?: () => number; failEnqueue?: boolean }): Harness {
  const enqueued: Enqueued[] = [];
  const seen = new Set<string>();
  const devnull = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });

  const deps: GatewayDeps = {
    idempotency: {
      async putIfAbsent(id) {
        if (seen.has(id)) return { firstSeen: false };
        seen.add(id);
        return { firstSeen: true };
      },
    },
    rawPayload: {
      async offloadIfLarge() {
        return { payloadRef: 'inline', inline: true };
      },
    },
    queue: {
      async enqueue(priority, envelope, options) {
        if (opts?.failEnqueue) throw new Error('enqueue failed');
        enqueued.push({ priority, envelope, inlineBody: options?.inlineBody });
      },
    },
    secrets: { slackSigningSecret: SLACK_SECRET, githubWebhookSecret: GITHUB_SECRET },
    logger: createLogger({ service: 'gateway-test', destination: devnull }),
    now: opts?.now,
  };

  return { deps, enqueued, seen };
}

export function githubHeaders(
  body: Buffer,
  event: string,
  deliveryId: string,
): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-github-event': event,
    'x-github-delivery': deliveryId,
    'x-hub-signature-256': signGitHub(GITHUB_SECRET, body),
  };
}

export function slackJsonHeaders(body: Buffer, ts: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-slack-request-timestamp': ts,
    'x-slack-signature': signSlack(SLACK_SECRET, ts, body),
  };
}

export function slackFormHeaders(body: Buffer, ts: string): Record<string, string> {
  return {
    'content-type': 'application/x-www-form-urlencoded',
    'x-slack-request-timestamp': ts,
    'x-slack-signature': signSlack(SLACK_SECRET, ts, body),
  };
}
