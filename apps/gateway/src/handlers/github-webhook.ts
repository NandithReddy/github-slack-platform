import { buildEnvelope } from '@ghsp/core';
import { newRequestId } from '@ghsp/observability';
import { verifyGitHub } from '../verify/github.js';
import { json, type HttpRequest, type HttpResponse } from '../http.js';
import type { GatewayDeps } from '../deps.js';
import { gitHubEventType, resolveGitHubResourceKey } from './github-resource.js';

export async function handleGitHubWebhook(
  req: HttpRequest,
  deps: GatewayDeps,
): Promise<HttpResponse> {
  if (
    !verifyGitHub(req.rawBody, req.headers['x-hub-signature-256'], deps.secrets.githubWebhookSecret)
  ) {
    return json(401, { error: 'invalid_signature' });
  }

  const event = req.headers['x-github-event'];
  const deliveryId = req.headers['x-github-delivery'];
  if (!event || !deliveryId) return json(400, { error: 'missing_headers' });

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(req.rawBody.toString('utf8')) as Record<string, unknown>;
  } catch {
    return json(400, { error: 'invalid_json' });
  }

  // Lifecycle: GitHub sends `ping` when a webhook is created (S2-7).
  if (event === 'ping') return json(200, { pong: true });

  const type = gitHubEventType(event, payload);
  const resourceKey = resolveGitHubResourceKey(event, payload);
  const requestId = newRequestId();

  const { firstSeen } = await deps.idempotency.putIfAbsent(deliveryId, {
    requestId,
    source: 'github',
    type,
  });
  if (!firstSeen) return json(200, { duplicate: true });

  const offload = await deps.rawPayload.offloadIfLarge(deliveryId, req.rawBody);

  const envelope = buildEnvelope({
    source: 'github',
    type,
    delivery_id: deliveryId,
    resource_key: resourceKey,
    payload_ref: offload.payloadRef,
    request_id: requestId,
  });

  try {
    await deps.queue.enqueue('notification', envelope, {
      inlineBody: offload.inline ? req.rawBody.toString('utf8') : undefined,
    });
  } catch (err) {
    // Non-2xx so GitHub redelivers (S3-7).
    deps.logger.error({ err, request_id: requestId }, 'enqueue failed');
    return json(500, { error: 'enqueue_failed' });
  }

  return json(200, { request_id: requestId, resource_key: resourceKey });
}
