import type { Pool, PoolClient } from 'pg';

/** Either a pool (admin/owner, bypasses RLS) or a tenant-scoped client from `withTenant`. */
export type Db = Pool | PoolClient;

export interface TenantRow {
  tenant_id: string;
  slack_team_id: string;
  enterprise_id: string | null;
  plan: string;
  status: string;
}

export async function createTenant(
  db: Db,
  input: { slackTeamId: string; enterpriseId?: string | null },
): Promise<TenantRow> {
  const res = await db.query<TenantRow>(
    `INSERT INTO tenant (slack_team_id, enterprise_id) VALUES ($1, $2)
     ON CONFLICT (slack_team_id) DO UPDATE SET enterprise_id = EXCLUDED.enterprise_id, status = 'active'
     RETURNING tenant_id, slack_team_id, enterprise_id, plan, status`,
    [input.slackTeamId, input.enterpriseId ?? null],
  );
  return res.rows[0] as TenantRow;
}

export async function findTenantBySlackTeam(
  db: Db,
  slackTeamId: string,
): Promise<TenantRow | undefined> {
  const res = await db.query<TenantRow>(
    `SELECT tenant_id, slack_team_id, enterprise_id, plan, status FROM tenant WHERE slack_team_id = $1`,
    [slackTeamId],
  );
  return res.rows[0];
}

export async function upsertSlackInstallation(
  db: Db,
  input: {
    tenantId: string;
    teamId: string;
    enterpriseId?: string | null;
    botUserId?: string | null;
    botTokenCipher: string;
    scopes: string[];
  },
): Promise<void> {
  await db.query(
    `INSERT INTO slack_installation (tenant_id, team_id, enterprise_id, bot_user_id, bot_token_cipher, scopes)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, team_id) DO UPDATE SET
       enterprise_id = EXCLUDED.enterprise_id, bot_user_id = EXCLUDED.bot_user_id,
       bot_token_cipher = EXCLUDED.bot_token_cipher, scopes = EXCLUDED.scopes`,
    [
      input.tenantId,
      input.teamId,
      input.enterpriseId ?? null,
      input.botUserId ?? null,
      input.botTokenCipher,
      input.scopes,
    ],
  );
}

export async function linkGithubInstallation(
  db: Db,
  input: {
    installationId: number;
    tenantId: string;
    orgLogin: string;
    repoSelection?: string | null;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO github_installation (installation_id, tenant_id, org_login, repo_selection)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (installation_id) DO UPDATE SET
       tenant_id = EXCLUDED.tenant_id, org_login = EXCLUDED.org_login,
       repo_selection = EXCLUDED.repo_selection, suspended_at = NULL`,
    [input.installationId, input.tenantId, input.orgLogin, input.repoSelection ?? null],
  );
}

export async function upsertUserLink(
  db: Db,
  input: {
    tenantId: string;
    slackUserId: string;
    githubUserId?: number | null;
    githubLogin?: string | null;
    userTokenCipher: string;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO user_link (tenant_id, slack_user_id, github_user_id, github_login, user_token_cipher)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tenant_id, slack_user_id) DO UPDATE SET
       github_user_id = EXCLUDED.github_user_id, github_login = EXCLUDED.github_login,
       user_token_cipher = EXCLUDED.user_token_cipher`,
    [
      input.tenantId,
      input.slackUserId,
      input.githubUserId ?? null,
      input.githubLogin ?? null,
      input.userTokenCipher,
    ],
  );
}

export async function tenantForInstallation(
  db: Db,
  installationId: number,
): Promise<string | undefined> {
  const res = await db.query<{ tenant_id: string }>(
    `SELECT tenant_id FROM github_installation WHERE installation_id = $1`,
    [installationId],
  );
  return res.rows[0]?.tenant_id;
}

/** Slack team ids visible in the current scope — used by the RLS isolation test. */
export async function listSlackTeamIds(db: Db): Promise<string[]> {
  const res = await db.query<{ team_id: string }>(
    `SELECT team_id FROM slack_installation ORDER BY team_id`,
  );
  return res.rows.map((r) => r.team_id);
}

/** Full tenant purge for uninstall (S2-7) and GDPR/CCPA erasure (D-4). Children cascade. */
export async function purgeTenant(db: Db, tenantId: string): Promise<void> {
  await db.query(`DELETE FROM audit_log WHERE tenant_id = $1`, [tenantId]);
  await db.query(`DELETE FROM tenant WHERE tenant_id = $1`, [tenantId]);
}

/** Erase a single user's link (GDPR/CCPA per-user erasure). */
export async function eraseUser(db: Db, tenantId: string, slackUserId: string): Promise<void> {
  await db.query(`DELETE FROM user_link WHERE tenant_id = $1 AND slack_user_id = $2`, [
    tenantId,
    slackUserId,
  ]);
}

export interface TenantExport {
  tenant: TenantRow | undefined;
  slack_installations: { team_id: string; enterprise_id: string | null; has_bot_token: boolean }[];
  github_installations: {
    installation_id: string;
    org_login: string;
    repo_selection: string | null;
  }[];
  user_links: { slack_user_id: string; github_login: string | null; has_user_token: boolean }[];
}

/** GDPR/CCPA data export (D-4). Returns stored records as metadata; never exports token ciphertext. */
export async function exportTenant(db: Db, tenantId: string): Promise<TenantExport> {
  const tenant = (
    await db.query<TenantRow>(
      `SELECT tenant_id, slack_team_id, enterprise_id, plan, status FROM tenant WHERE tenant_id = $1`,
      [tenantId],
    )
  ).rows[0];

  const slack = await db.query<{
    team_id: string;
    enterprise_id: string | null;
    has_bot_token: boolean;
  }>(
    `SELECT team_id, enterprise_id, (bot_token_cipher IS NOT NULL) AS has_bot_token
     FROM slack_installation WHERE tenant_id = $1`,
    [tenantId],
  );

  const github = await db.query<{
    installation_id: string;
    org_login: string;
    repo_selection: string | null;
  }>(
    `SELECT installation_id::text AS installation_id, org_login, repo_selection
     FROM github_installation WHERE tenant_id = $1`,
    [tenantId],
  );

  const users = await db.query<{
    slack_user_id: string;
    github_login: string | null;
    has_user_token: boolean;
  }>(
    `SELECT slack_user_id, github_login, (user_token_cipher IS NOT NULL) AS has_user_token
     FROM user_link WHERE tenant_id = $1`,
    [tenantId],
  );

  return {
    tenant,
    slack_installations: slack.rows,
    github_installations: github.rows,
    user_links: users.rows,
  };
}
