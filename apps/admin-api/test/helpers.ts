import { type Logger, createMetrics, createHealth } from '@ghsp/observability';
import type {
  Vault,
  TenantRow,
  TenantExport,
  AuditRow,
  ApproverRow,
  PolicyRow,
  SubscriptionRow,
} from '@ghsp/store';
import type { AdminDeps } from '../src/deps.js';
import type { AdminStore } from '../src/store.js';
import type {
  SlackOAuthClient,
  SlackOAuthResult,
  GitHubUserClient,
  GitHubAppClient,
} from '../src/oauth-clients.js';
import type { HttpRequest } from '../src/http.js';

export const STATE_SECRET = 'test-state-secret';
export const ADMIN_TOKEN = 'test-admin-token';

/** Deterministic fake vault: reversible, obviously-fake "cipher" so tests can assert round-trips. */
export function fakeVault(): Vault {
  return {
    encrypt: (plaintext) => Promise.resolve(`enc(${plaintext})`),
    decrypt: (blob) => Promise.resolve(blob.replace(/^enc\(/, '').replace(/\)$/, '')),
  };
}

export interface FakeStore extends AdminStore {
  tenants: Map<string, TenantRow>;
  slackByTeam: Map<string, string>;
  installToTenant: Map<number, string>;
  slackInstalls: { tenantId: string; botTokenCipher: string }[];
  userLinks: { tenantId: string; slackUserId: string; userTokenCipher: string }[];
  linkedGithub: { installationId: number; tenantId: string; orgLogin: string }[];
  purged: string[];
  // Phase 7 operate: seedable in-memory state for the admin surface.
  auditByTenant: Map<string, AuditRow[]>;
  chainOkByTenant: Map<string, boolean>;
  approversByTenant: Map<string, ApproverRow[]>;
  policyByTenant: Map<string, PolicyRow>;
  subscriptionsByTenant: Map<string, SubscriptionRow[]>;
}

export function fakeStore(): FakeStore {
  const tenants = new Map<string, TenantRow>();
  const slackByTeam = new Map<string, string>();
  const installToTenant = new Map<number, string>();
  const slackInstalls: FakeStore['slackInstalls'] = [];
  const userLinks: FakeStore['userLinks'] = [];
  const linkedGithub: FakeStore['linkedGithub'] = [];
  const purged: string[] = [];
  const auditByTenant = new Map<string, AuditRow[]>();
  const chainOkByTenant = new Map<string, boolean>();
  const approversByTenant = new Map<string, ApproverRow[]>();
  const policyByTenant = new Map<string, PolicyRow>();
  const subscriptionsByTenant = new Map<string, SubscriptionRow[]>();
  let seq = 0;

  const store: FakeStore = {
    tenants,
    slackByTeam,
    installToTenant,
    slackInstalls,
    userLinks,
    linkedGithub,
    purged,
    auditByTenant,
    chainOkByTenant,
    approversByTenant,
    policyByTenant,
    subscriptionsByTenant,
    createTenant({ slackTeamId, enterpriseId }) {
      const existing = slackByTeam.get(slackTeamId);
      if (existing) return Promise.resolve(tenants.get(existing) as TenantRow);
      const tenant_id = `tenant-${++seq}`;
      const row: TenantRow = {
        tenant_id,
        slack_team_id: slackTeamId,
        enterprise_id: enterpriseId ?? null,
        plan: 'free',
        status: 'active',
      };
      tenants.set(tenant_id, row);
      slackByTeam.set(slackTeamId, tenant_id);
      return Promise.resolve(row);
    },
    findTenantBySlackTeam(slackTeamId) {
      const id = slackByTeam.get(slackTeamId);
      return Promise.resolve(id ? tenants.get(id) : undefined);
    },
    upsertSlackInstallation(input) {
      slackInstalls.push({ tenantId: input.tenantId, botTokenCipher: input.botTokenCipher });
      return Promise.resolve();
    },
    linkGithubInstallation(input) {
      installToTenant.set(input.installationId, input.tenantId);
      linkedGithub.push({
        installationId: input.installationId,
        tenantId: input.tenantId,
        orgLogin: input.orgLogin,
      });
      return Promise.resolve();
    },
    upsertUserLink(input) {
      userLinks.push({
        tenantId: input.tenantId,
        slackUserId: input.slackUserId,
        userTokenCipher: input.userTokenCipher,
      });
      return Promise.resolve();
    },
    tenantForInstallation(installationId) {
      return Promise.resolve(installToTenant.get(installationId));
    },
    purgeTenant(tenantId) {
      purged.push(tenantId);
      return Promise.resolve();
    },
    exportTenant(tenantId) {
      const tenant = tenants.get(tenantId);
      const dump: TenantExport = {
        tenant,
        slack_installations: slackInstalls
          .filter((s) => s.tenantId === tenantId)
          .map(() => ({ team_id: 't', enterprise_id: null, has_bot_token: true })),
        github_installations: linkedGithub
          .filter((g) => g.tenantId === tenantId)
          .map((g) => ({
            installation_id: String(g.installationId),
            org_login: g.orgLogin,
            repo_selection: null,
          })),
        user_links: userLinks
          .filter((u) => u.tenantId === tenantId)
          .map((u) => ({ slack_user_id: u.slackUserId, github_login: null, has_user_token: true })),
      };
      return Promise.resolve(dump);
    },

    listAudit(tenantId) {
      return Promise.resolve(auditByTenant.get(tenantId) ?? []);
    },
    verifyAuditChain(tenantId) {
      const rows = auditByTenant.get(tenantId) ?? [];
      const ok = chainOkByTenant.get(tenantId) ?? true;
      if (ok) return Promise.resolve({ ok: true, count: rows.length });
      const brokenAtId = rows[0]?.id;
      return Promise.resolve({
        ok: false,
        count: rows.length,
        ...(brokenAtId !== undefined ? { brokenAtId } : {}),
      });
    },
    listApprovers(tenantId) {
      return Promise.resolve(approversByTenant.get(tenantId) ?? []);
    },
    addApprover({ tenantId, environment, slackUserId }) {
      const list = approversByTenant.get(tenantId) ?? [];
      if (!list.some((a) => a.environment === environment && a.slack_user_id === slackUserId)) {
        list.push({ environment, slack_user_id: slackUserId });
      }
      approversByTenant.set(tenantId, list);
      return Promise.resolve();
    },
    removeApprover({ tenantId, environment, slackUserId }) {
      const list = approversByTenant.get(tenantId) ?? [];
      const next = list.filter(
        (a) => !(a.environment === environment && a.slack_user_id === slackUserId),
      );
      approversByTenant.set(tenantId, next);
      return Promise.resolve(next.length !== list.length);
    },
    getPolicy(tenantId) {
      return Promise.resolve(policyByTenant.get(tenantId));
    },
    upsertPolicy({ tenantId, allowedRepos, allowedActions }) {
      const row: PolicyRow = {
        tenant_id: tenantId,
        allowed_repos: allowedRepos,
        allowed_actions: allowedActions,
      };
      policyByTenant.set(tenantId, row);
      return Promise.resolve(row);
    },
    listSubscriptions(tenantId, channelId) {
      const list = subscriptionsByTenant.get(tenantId) ?? [];
      return Promise.resolve(channelId ? list.filter((s) => s.channel_id === channelId) : list);
    },
    ping() {
      return Promise.resolve(true);
    },
  };
  return store;
}

export function fakeSlackOAuth(result: SlackOAuthResult): SlackOAuthClient {
  return { exchangeCode: () => Promise.resolve(result) };
}

export function fakeGitHubUser(userToken: string): GitHubUserClient {
  return { exchangeUserCode: () => Promise.resolve({ userToken }) };
}

export function fakeGitHubApp(orgLogin: string): GitHubAppClient {
  return { getInstallation: () => Promise.resolve({ orgLogin, repoSelection: 'all' }) };
}

export function fakeLogger(): Logger {
  const noop = (): void => {};
  return {
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    trace: noop,
    fatal: noop,
  } as unknown as Logger;
}

export function makeDeps(overrides: Partial<AdminDeps> = {}): AdminDeps & { store: FakeStore } {
  const store = (overrides.store as FakeStore | undefined) ?? fakeStore();
  return {
    store,
    vault: overrides.vault ?? fakeVault(),
    slackOAuth:
      overrides.slackOAuth ??
      fakeSlackOAuth({
        teamId: 'T123',
        enterpriseId: null,
        botUserId: 'U_BOT',
        botToken: 'xoxb-secret',
        scopes: ['chat:write'],
      }),
    githubOAuth: overrides.githubOAuth ?? fakeGitHubUser('gho-secret'),
    githubApp: overrides.githubApp ?? fakeGitHubApp('acme-org'),
    config: overrides.config ?? {
      stateSecret: STATE_SECRET,
      publicBaseUrl: 'https://admin.example.com',
      slackClientId: 'slack-client',
      slackInstallScopes: ['chat:write', 'commands'],
      githubAppSlug: 'ghsp-dev',
      githubClientId: 'gh-client',
      adminToken: ADMIN_TOKEN,
    },
    logger: overrides.logger ?? fakeLogger(),
    metrics: overrides.metrics ?? createMetrics(),
    health: overrides.health ?? createHealth({ postgres: () => store.ping() }),
    now: overrides.now,
  };
}

export function req(
  method: string,
  path: string,
  opts: { query?: string; headers?: Record<string, string>; body?: string } = {},
): HttpRequest {
  return {
    method,
    path,
    query: opts.query ?? '',
    headers: opts.headers ?? {},
    rawBody: Buffer.from(opts.body ?? ''),
  };
}
