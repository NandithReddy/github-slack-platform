import type { Db } from './repos.js';

/**
 * Subscriptions: which repo + event types route to which Slack channel (ARCHITECTURE §5).
 * Tenant-scoped — call through `withTenant` so RLS restricts reads/writes to one tenant.
 */
export interface SubscriptionRow {
  id: string;
  tenant_id: string;
  channel_id: string;
  repo: string;
  event_types: string[];
  filters: Record<string, unknown>;
  enabled: boolean;
}

/** Upsert a subscription for (tenant, channel, repo); an empty `eventTypes` means "all events". */
export async function createSubscription(
  db: Db,
  input: {
    tenantId: string;
    channelId: string;
    repo: string;
    eventTypes?: string[];
    filters?: Record<string, unknown>;
  },
): Promise<SubscriptionRow> {
  const res = await db.query<SubscriptionRow>(
    `INSERT INTO subscription (tenant_id, channel_id, repo, event_types, filters, enabled)
     VALUES ($1, $2, $3, $4, $5::jsonb, true)
     ON CONFLICT (tenant_id, channel_id, repo) DO UPDATE SET
       event_types = EXCLUDED.event_types, filters = EXCLUDED.filters, enabled = true
     RETURNING id, tenant_id, channel_id, repo, event_types, filters, enabled`,
    [
      input.tenantId,
      input.channelId,
      input.repo,
      input.eventTypes ?? [],
      JSON.stringify(input.filters ?? {}),
    ],
  );
  return res.rows[0] as SubscriptionRow;
}

/**
 * Enabled subscriptions for a repo that match an event type (an empty `event_types` subscribes to
 * all). `eventType` should be the event's first segment, e.g. `pull_request`.
 */
export async function listMatchingSubscriptions(
  db: Db,
  repo: string,
  eventType: string,
): Promise<SubscriptionRow[]> {
  const res = await db.query<SubscriptionRow>(
    `SELECT id, tenant_id, channel_id, repo, event_types, filters, enabled
     FROM subscription
     WHERE repo = $1 AND enabled
       AND (cardinality(event_types) = 0 OR $2 = ANY(event_types))
     ORDER BY channel_id`,
    [repo, eventType],
  );
  return res.rows;
}

export async function listSubscriptions(db: Db, channelId?: string): Promise<SubscriptionRow[]> {
  if (channelId !== undefined) {
    const res = await db.query<SubscriptionRow>(
      `SELECT id, tenant_id, channel_id, repo, event_types, filters, enabled
       FROM subscription WHERE channel_id = $1 ORDER BY repo`,
      [channelId],
    );
    return res.rows;
  }
  const res = await db.query<SubscriptionRow>(
    `SELECT id, tenant_id, channel_id, repo, event_types, filters, enabled
     FROM subscription ORDER BY channel_id, repo`,
  );
  return res.rows;
}

/** Remove a subscription; returns whether a row was deleted. */
export async function deleteSubscription(
  db: Db,
  input: { channelId: string; repo: string },
): Promise<boolean> {
  const res = await db.query(`DELETE FROM subscription WHERE channel_id = $1 AND repo = $2`, [
    input.channelId,
    input.repo,
  ]);
  return (res.rowCount ?? 0) > 0;
}
