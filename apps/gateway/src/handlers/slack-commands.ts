import { buildEnvelope } from '@ghsp/core';
import { newRequestId } from '@ghsp/observability';
import { verifySlack } from '../verify/slack.js';
import { json, type HttpRequest, type HttpResponse } from '../http.js';
import type { GatewayDeps } from '../deps.js';

/** Fast ephemeral ack; the real work happens off the interactive queue. */
function ack(): HttpResponse {
  return json(200, { response_type: 'ephemeral', text: 'Working on it…' });
}

export async function handleSlackCommands(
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
  const teamId = form.get('team_id') ?? 'unknown';
  const triggerId = form.get('trigger_id') ?? '';
  const requestId = newRequestId();
  const deliveryId = `cmd:${triggerId || requestId}`;

  const { firstSeen } = await deps.idempotency.putIfAbsent(deliveryId, {
    requestId,
    source: 'slack',
    type: 'slack.command',
  });
  if (!firstSeen) return ack();

  const offload = await deps.rawPayload.offloadIfLarge(deliveryId, req.rawBody);

  const envelope = buildEnvelope({
    source: 'slack',
    type: 'slack.command',
    delivery_id: deliveryId,
    resource_key: `slack:${teamId}:cmd`,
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

  return ack();
}
