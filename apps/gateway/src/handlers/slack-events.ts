import { buildEnvelope } from '@ghsp/core';
import { newRequestId } from '@ghsp/observability';
import { verifySlack } from '../verify/slack.js';
import { json, type HttpRequest, type HttpResponse } from '../http.js';
import type { GatewayDeps } from '../deps.js';
import { obj, str } from '../payload.js';

export async function handleSlackEvents(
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

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(req.rawBody.toString('utf8')) as Record<string, unknown>;
  } catch {
    return json(400, { error: 'invalid_json' });
  }

  // Lifecycle: endpoint registration handshake (S2-7).
  if (str(body['type']) === 'url_verification') {
    return json(200, { challenge: str(body['challenge']) ?? '' });
  }

  const eventId = str(body['event_id']);
  if (!eventId) return json(400, { error: 'missing_event_id' });

  const event = obj(body['event']);
  const type = str(event?.['type']) ?? 'unknown';
  const teamId = str(body['team_id']) ?? 'unknown';
  const requestId = newRequestId();

  const { firstSeen } = await deps.idempotency.putIfAbsent(eventId, {
    requestId,
    source: 'slack',
    type,
  });
  if (!firstSeen) return json(200, { duplicate: true });

  const offload = await deps.rawPayload.offloadIfLarge(eventId, req.rawBody);

  const envelope = buildEnvelope({
    source: 'slack',
    type,
    delivery_id: eventId,
    resource_key: `slack:${teamId}`,
    payload_ref: offload.payloadRef,
    request_id: requestId,
  });

  // `link_shared` is Slack-inbound and user-facing (someone pasted a link and expects a quick
  // preview), so it goes on the interactive queue, which worker-actions — the sole consumer of all
  // Slack-inbound work — drains for the unfurl pipeline (ADR 0010). Other events go to notification.
  const priority = type === 'link_shared' ? 'interactive' : 'notification';
  try {
    await deps.queue.enqueue(priority, envelope, {
      inlineBody: offload.inline ? req.rawBody.toString('utf8') : undefined,
    });
  } catch (err) {
    deps.logger.error({ err, request_id: requestId }, 'enqueue failed');
    return json(500, { error: 'enqueue_failed' });
  }

  return json(200, { request_id: requestId });
}
