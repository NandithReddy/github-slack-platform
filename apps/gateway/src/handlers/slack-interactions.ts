import { buildEnvelope, ACTION_IDS, decodeActionTarget, buildCommentModalView } from '@ghsp/core';
import { newRequestId } from '@ghsp/observability';
import { verifySlack } from '../verify/slack.js';
import { json, type HttpRequest, type HttpResponse } from '../http.js';
import type { GatewayDeps } from '../deps.js';
import { obj, str } from '../payload.js';

/**
 * Does this interaction need a modal opened synchronously (REVIEW S1-1)? True for the "Comment"
 * button: `trigger_id`s expire ~3s after the interaction, so `views.open` cannot wait for a worker.
 * This is the one deliberate exception to ack-first (ARCHITECTURE §4, ADR 0009).
 */
export function interactionNeedsModal(payload: Record<string, unknown>): boolean {
  if (str(payload['type']) !== 'block_actions') return false;
  const actions = payload['actions'];
  const first = Array.isArray(actions) ? obj(actions[0]) : undefined;
  return str(first?.['action_id']) === ACTION_IDS.comment;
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

  // S1-1 fast path: open the Comment modal synchronously and do NOT enqueue. The modal's
  // submission arrives later as a separate `view_submission` interaction, handled below.
  if (interactionNeedsModal(payload) && deps.openModal && deps.resolveBotToken) {
    return openCommentModal(payload, deps);
  }

  const type = str(payload['type']);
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

  // A `view_submission` must be acked with an empty 200 body to close the modal; anything else
  // would be read by Slack as a response_action.
  if (type === 'view_submission') return { status: 200, body: '' };
  return json(200, { ok: true });
}

/** Resolve the bot token, open the Comment modal, and ack. Never enqueues. */
async function openCommentModal(
  payload: Record<string, unknown>,
  deps: GatewayDeps,
): Promise<HttpResponse> {
  const triggerId = str(payload['trigger_id']) ?? '';
  const teamId = str(obj(payload['team'])?.['id']) ?? '';
  const actions = payload['actions'];
  const first = Array.isArray(actions) ? obj(actions[0]) : undefined;
  const target = decodeActionTarget(str(first?.['value']) ?? '');

  if (triggerId && target && deps.resolveBotToken && deps.openModal) {
    try {
      const token = await deps.resolveBotToken(teamId);
      if (token) await deps.openModal(token, triggerId, buildCommentModalView(target));
    } catch (err) {
      deps.logger.error({ err }, 'views.open failed');
    }
  }
  // Ack regardless: the trigger_id is single-use and Slack needs a fast 200.
  return json(200, {});
}
