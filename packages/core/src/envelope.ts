import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/**
 * The internal event envelope that every queued message carries (ARCHITECTURE §9).
 *
 * Two fields extend the §9 shape per the design review:
 *  - `envelope_version`: lets workers accept the current and previous schema (ARCHITECTURE §10).
 *  - `state_version`:    a monotonic version used to refuse stale `chat.update`s (REVIEW S1-4 / S3-5).
 */
export const ENVELOPE_VERSION = 1 as const;

export const EventEnvelopeSchema = z.object({
  envelope_version: z.literal(ENVELOPE_VERSION).default(ENVELOPE_VERSION),
  request_id: z.string().uuid(),
  /** Null until tenant resolution lands in phase 2. */
  tenant_id: z.string().uuid().nullable(),
  source: z.enum(['github', 'slack']),
  /**
   * Lower_snake event type with optional dotted segments, e.g. `pull_request.opened`,
   * `link_shared`, `push`. Some platform events (GitHub `push`/`ping`, Slack `link_shared`)
   * have no action segment, so a single segment is valid.
   */
  type: z
    .string()
    .min(1)
    .regex(/^[a-z0-9_]+(\.[a-z0-9_]+)*$/, 'type must be lower_snake, optionally dotted'),
  /** External id used for idempotency (GitHub `X-GitHub-Delivery` or Slack `event_id`). */
  delivery_id: z.string().min(1),
  resource_key: z.string().min(1),
  received_at: z.string().datetime(),
  /** `inline` for small payloads, or an `s3://bucket/key` reference for large ones. */
  payload_ref: z.string().min(1),
  attempt: z.number().int().nonnegative().default(0),
  state_version: z.number().int().nonnegative().default(0),
});

export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>;

export interface BuildEnvelopeInput {
  source: EventEnvelope['source'];
  type: string;
  delivery_id: string;
  resource_key: string;
  payload_ref: string;
  tenant_id?: string | null;
  request_id?: string;
  received_at?: string;
  attempt?: number;
  state_version?: number;
}

/** Construct a validated envelope, filling ids, timestamp and defaults. */
export function buildEnvelope(input: BuildEnvelopeInput): EventEnvelope {
  return EventEnvelopeSchema.parse({
    envelope_version: ENVELOPE_VERSION,
    request_id: input.request_id ?? randomUUID(),
    tenant_id: input.tenant_id ?? null,
    source: input.source,
    type: input.type,
    delivery_id: input.delivery_id,
    resource_key: input.resource_key,
    received_at: input.received_at ?? new Date().toISOString(),
    payload_ref: input.payload_ref,
    attempt: input.attempt ?? 0,
    state_version: input.state_version ?? 0,
  });
}

/** Parse untrusted input into an envelope, throwing on any problem. */
export function parseEnvelope(value: unknown): EventEnvelope {
  return EventEnvelopeSchema.parse(value);
}

/** Non-throwing variant for callers that handle the failure path themselves. */
export function safeParseEnvelope(value: unknown): z.SafeParseReturnType<unknown, EventEnvelope> {
  return EventEnvelopeSchema.safeParse(value);
}
