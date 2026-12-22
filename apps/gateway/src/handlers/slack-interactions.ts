import { buildEnvelope } from '@ghsp/core';
import { newRequestId } from '@ghsp/observability';
import { verifySlack } from '../verify/slack.js';
import { json, type HttpRequest, type HttpResponse } from '../http.js';
import type { GatewayDeps } from '../deps.js';
import { obj, str } from '../payload.js';

/**
 * Reserved synchronous fast-path seam (REVIEW S1-1). An interaction that must open a modal will,
 * in phase 4, call Slack `views.open` with the `trigger_id` synchronously here BEFORE enqueue,
 * because trigger_ids expire ~3s after the interaction. Phase 1 opens no modals.
 */
export function interactionNeedsModal(_payload: Record<string, unknown>): boolean {
  return false;
}

export async function handleSlackInteractions(
  req: HttpRequest,
  deps: GatewayDeps,
): Promise<HttpResponse> {
  const now = deps.now?.() ?? Date.now();
  const verdict = verifySlack(
    req.rawBody,
    req.headers['x-slack-signature'],
    req.headers['x-slack-request-timestamp'],
    deps.secrets.slackSigningSecret,
    now,
  );
  if (!verdict.ok) return json(401, { error: verdict.reason });

  const form = new URLSearchParams(req.rawBody.toString('utf8'));
  const raw = form.get('payload');
  if (!raw) return json(400, { error: 'missing_payload' });

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return json(400, { error: 'invalid_json' });
  }

  if (interactionNeedsModal(payload)) {
    // phase 4: synchronous views.open(trigger_id) goes here, before enqueue.
  }

  const triggerId = str(payload['trigger_id']) ?? '';
  const teamId = str(obj(payload['team'])?.['id']) ?? 'unknown';
  const requestId = newRequestId();
  const deliveryId = `interaction:${triggerId || requestId}`;

  const { firstSeen } = await deps.idempotency.putIfAbsent(deliveryId, {
    requestId,
    source: 'slack',
    type: 'slack.interaction',
  });
  if (!firstSeen) return json(200, { duplicate: true });

  const offload = await deps.rawPayload.offloadIfLarge(deliveryId, req.rawBody);

  const envelope = buildEnvelope({
    source: 'slack',
    type: 'slack.interaction',
    delivery_id: deliveryId,
    resource_key: `slack:${teamId}:interaction`,
    payload_ref: offload.payloadRef,
    request_id: requestId,
  });

  try {
    await deps.queue.enqueue('interactive', envelope, {
      inlineBody: offload.inline ? req.rawBody.toString('utf8') : undefined,
    });
  } catch (err) {
    deps.logger.error({ err, request_id: requestId }, 'enqueue failed');
    return json(500, { error: 'enqueue_failed' });
  }

  return json(200, { ok: true });
}
