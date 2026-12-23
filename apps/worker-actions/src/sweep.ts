import type { Logger } from '@ghsp/observability';
import type { SlackClient } from '@ghsp/slack-client';
import type { DeployApprovalRow } from '@ghsp/store';

/**
 * Expire stale deploy approvals (D-11 = hold + notice). For each pending approval past its expiry we
 * mark it `expired` and post a Slack notice; we do **not** send a GitHub reject — GitHub keeps its
 * own gate state (RESEARCH §10). The cross-tenant scan runs as the owner; the per-row update runs
 * under the row's tenant (RLS). A durable scheduler replaces this periodic sweep in phase 6.
 */

export interface SweepDeps {
  listExpired(now: Date): Promise<DeployApprovalRow[]>;
  /** Mark expired under the row's tenant; `false` if it was already decided (lost the race). */
  markExpired(tenantId: string, id: string, now: Date): Promise<boolean>;
  slackFor(tenantId: string): Promise<SlackClient>;
  logger: Logger;
}

export async function sweepExpiredApprovals(deps: SweepDeps, now: Date): Promise<number> {
  const stale = await deps.listExpired(now);
  let expired = 0;
  for (const row of stale) {
    const ok = await deps.markExpired(row.tenant_id, row.id, now);
    if (!ok) continue; // decided between scan and update
    expired += 1;
    if (row.channel_id && row.message_ts) {
      try {
        const slack = await deps.slackFor(row.tenant_id);
        await slack.update({
          channel: row.channel_id,
          ts: row.message_ts,
          text: `Deploy approval expired: ${row.repo} → ${row.environment}`,
          blocks: [
            {
              type: 'context',
              elements: [
                {
                  type: 'mrkdwn',
                  text: `:hourglass: Approval expired for *${row.repo} → ${row.environment}* — no decision in time. GitHub's gate is unchanged.`,
                },
              ],
            },
          ],
        });
      } catch (err) {
        deps.logger.warn({ err, approval: row.id }, 'failed to post expiry notice');
      }
    }
  }
  if (expired > 0) deps.logger.info({ expired }, 'expired stale deploy approvals');
  return expired;
}
