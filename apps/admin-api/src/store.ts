import type { Pool } from 'pg';
import {
  createTenant,
  findTenantBySlackTeam,
  upsertSlackInstallation,
  linkGithubInstallation,
  upsertUserLink,
  tenantForInstallation,
  purgeTenant,
  exportTenant,
  withTenant,
  listAudit,
  verifyAuditChain,
  listApprovers,
  addApprover,
  removeApprover,
  getPolicy,
  upsertPolicy,
  listSubscriptions,
  type TenantRow,
  type TenantExport,
  type AuditRow,
  type ChainVerification,
  type ApproverRow,
  type PolicyRow,
  type SubscriptionRow,
} from '@ghsp/store';

/** The store surface the admin-api handlers use. Backed by Postgres in prod; faked in unit tests. */
export interface AdminStore {
  createTenant(input: { slackTeamId: string; enterpriseId?: string | null }): Promise<TenantRow>;
  findTenantBySlackTeam(slackTeamId: string): Promise<TenantRow | undefined>;
  upsertSlackInstallation(input: {
    tenantId: string;
    teamId: string;
    enterpriseId?: string | null;
    botUserId?: string | null;
    botTokenCipher: string;
    scopes: string[];
  }): Promise<void>;
  linkGithubInstallation(input: {
    installationId: number;
    tenantId: string;
    orgLogin: string;
    repoSelection?: string | null;
  }): Promise<void>;
  upsertUserLink(input: {
    tenantId: string;
    slackUserId: string;
    githubUserId?: number | null;
    githubLogin?: string | null;
    userTokenCipher: string;
  }): Promise<void>;
  tenantForInstallation(installationId: number): Promise<string | undefined>;
  purgeTenant(tenantId: string): Promise<void>;
  exportTenant(tenantId: string): Promise<TenantExport>;

  // Phase 7 operate: tenant-scoped admin reads/writes (through RLS via withTenant) + a DB ping.
  listAudit(tenantId: string): Promise<AuditRow[]>;
  verifyAuditChain(tenantId: string): Promise<ChainVerification>;
  listApprovers(tenantId: string): Promise<ApproverRow[]>;
  addApprover(input: { tenantId: string; environment: string; slackUserId: string }): Promise<void>;
  removeApprover(input: {
    tenantId: string;
    environment: string;
    slackUserId: string;
  }): Promise<boolean>;
  getPolicy(tenantId: string): Promise<PolicyRow | undefined>;
  upsertPolicy(input: {
    tenantId: string;
    allowedRepos: string[];
    allowedActions: string[];
  }): Promise<PolicyRow>;
  listSubscriptions(tenantId: string, channelId?: string): Promise<SubscriptionRow[]>;
  /** Readiness probe: is Postgres reachable? */
  ping(): Promise<boolean>;
}

/** Admin/owner connection (bypasses RLS) for install and privileged operations. */
export function createPgStore(pool: Pool): AdminStore {
  return {
    createTenant: (input) => createTenant(pool, input),
    findTenantBySlackTeam: (team) => findTenantBySlackTeam(pool, team),
    upsertSlackInstallation: (input) => upsertSlackInstallation(pool, input),
    linkGithubInstallation: (input) => linkGithubInstallation(pool, input),
    upsertUserLink: (input) => upsertUserLink(pool, input),
    tenantForInstallation: (id) => tenantForInstallation(pool, id),
    purgeTenant: (id) => purgeTenant(pool, id),
    exportTenant: (id) => exportTenant(pool, id),

    listAudit: (tenantId) => withTenant(pool, tenantId, (c) => listAudit(c, tenantId)),
    verifyAuditChain: (tenantId) =>
      withTenant(pool, tenantId, (c) => verifyAuditChain(c, tenantId)),
    listApprovers: (tenantId) => withTenant(pool, tenantId, (c) => listApprovers(c, tenantId)),
    addApprover: (input) =>
      withTenant(pool, input.tenantId, (c) =>
        addApprover(c, {
          tenantId: input.tenantId,
          environment: input.environment,
          slackUserId: input.slackUserId,
        }),
      ),
    removeApprover: (input) =>
      withTenant(pool, input.tenantId, (c) =>
        removeApprover(c, {
          tenantId: input.tenantId,
          environment: input.environment,
          slackUserId: input.slackUserId,
        }),
      ),
    getPolicy: (tenantId) => withTenant(pool, tenantId, (c) => getPolicy(c, tenantId)),
    upsertPolicy: (input) =>
      withTenant(pool, input.tenantId, (c) =>
        upsertPolicy(c, {
          tenantId: input.tenantId,
          allowedRepos: input.allowedRepos,
          allowedActions: input.allowedActions,
        }),
      ),
    listSubscriptions: (tenantId, channelId) =>
      withTenant(pool, tenantId, (c) => listSubscriptions(c, channelId)),
    ping: async () => {
      await pool.query('SELECT 1');
      return true;
    },
  };
}
