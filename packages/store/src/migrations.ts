/**
 * Forward-only migrations (ARCHITECTURE §5: "forward-only migrations; expand, backfill, contract").
 * SQL is embedded as strings so nothing has to be copied into `dist` at build time. Never edit a
 * shipped migration — add a new one.
 */
export interface Migration {
  id: string;
  sql: string;
}

const CORE_TABLES = `
CREATE TABLE IF NOT EXISTS tenant (
  tenant_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slack_team_id text UNIQUE NOT NULL,
  enterprise_id text,
  plan          text NOT NULL DEFAULT 'free',
  status        text NOT NULL DEFAULT 'active',
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS slack_installation (
  tenant_id        uuid NOT NULL REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  team_id          text NOT NULL,
  enterprise_id    text,
  bot_user_id      text,
  bot_token_cipher text NOT NULL,
  scopes           text[] NOT NULL DEFAULT '{}',
  installed_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, team_id)
);

CREATE TABLE IF NOT EXISTS github_installation (
  installation_id bigint PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  org_login       text NOT NULL,
  repo_selection  text,
  suspended_at    timestamptz,
  linked_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS github_installation_tenant_idx ON github_installation(tenant_id);

CREATE TABLE IF NOT EXISTS user_link (
  tenant_id         uuid NOT NULL REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  slack_user_id     text NOT NULL,
  github_user_id    bigint,
  github_login      text,
  user_token_cipher text NOT NULL,
  linked_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, slack_user_id)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id        bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL,
  actor     text,
  action    text NOT NULL,
  target    text,
  at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_log_tenant_idx ON audit_log(tenant_id);
`;

// RLS enforced for a non-owner role (ghsp_app). The admin/owner connection bypasses RLS for
// install and migrations; tenant-scoped reads SET LOCAL ROLE ghsp_app so policies apply (S2-3).
const RLS = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'ghsp_app') THEN
    CREATE ROLE ghsp_app NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO ghsp_app;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON tenant, slack_installation, github_installation, user_link, audit_log TO ghsp_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ghsp_app;

ALTER TABLE tenant ENABLE ROW LEVEL SECURITY;
ALTER TABLE slack_installation ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_installation ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON tenant;
CREATE POLICY tenant_isolation ON tenant
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

DROP POLICY IF EXISTS si_isolation ON slack_installation;
CREATE POLICY si_isolation ON slack_installation
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

DROP POLICY IF EXISTS gi_isolation ON github_installation;
CREATE POLICY gi_isolation ON github_installation
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

DROP POLICY IF EXISTS ul_isolation ON user_link;
CREATE POLICY ul_isolation ON user_link
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

DROP POLICY IF EXISTS al_isolation ON audit_log;
CREATE POLICY al_isolation ON audit_log
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
`;

// Phase 3: subscriptions (which repo+events go to which Slack channel). RLS-scoped like the rest;
// ghsp_app (created in 0002) is granted here because the table is new.
const SUBSCRIPTIONS = `
CREATE TABLE IF NOT EXISTS subscription (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  channel_id  text NOT NULL,
  repo        text NOT NULL,
  event_types text[] NOT NULL DEFAULT '{}',
  filters     jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled     boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, channel_id, repo)
);
CREATE INDEX IF NOT EXISTS subscription_repo_idx ON subscription(tenant_id, repo);

GRANT SELECT, INSERT, UPDATE, DELETE ON subscription TO ghsp_app;

ALTER TABLE subscription ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sub_isolation ON subscription;
CREATE POLICY sub_isolation ON subscription
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
`;

// Phase 4: per-tenant action policy (allowed repos/actions) + audit columns for action outcomes.
const POLICY_AND_AUDIT = `
CREATE TABLE IF NOT EXISTS policy (
  tenant_id       uuid PRIMARY KEY REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  allowed_repos   text[] NOT NULL DEFAULT '{}',
  allowed_actions text[] NOT NULL DEFAULT '{}',
  updated_at      timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON policy TO ghsp_app;

ALTER TABLE policy ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS policy_isolation ON policy;
CREATE POLICY policy_isolation ON policy
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS request_id text;
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS outcome text;
`;

// Phase 5: deploy-approval gate records and the per-tenant approver list (separation of duties).
const DEPLOY_APPROVALS = `
CREATE TABLE IF NOT EXISTS deploy_approval (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  repo            text NOT NULL,
  run_id          bigint NOT NULL,
  environment     text NOT NULL,
  callback_url    text NOT NULL,
  requester_login text,
  channel_id      text,
  message_ts      text,
  state           text NOT NULL DEFAULT 'pending',
  decided_by      text,
  decided_at      timestamptz,
  expires_at      timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS deploy_approval_pending
  ON deploy_approval (state, expires_at) WHERE state = 'pending';

GRANT SELECT, INSERT, UPDATE, DELETE ON deploy_approval TO ghsp_app;

ALTER TABLE deploy_approval ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS deploy_approval_isolation ON deploy_approval;
CREATE POLICY deploy_approval_isolation ON deploy_approval
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

-- Per-tenant approver list. environment = '' means "all environments".
CREATE TABLE IF NOT EXISTS approver (
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  environment   text NOT NULL DEFAULT '',
  slack_user_id text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, environment, slack_user_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON approver TO ghsp_app;

ALTER TABLE approver ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS approver_isolation ON approver;
CREATE POLICY approver_isolation ON approver
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
`;

// Phase 7: tamper-evident audit log (REVIEW S3-4). Each row stores the hash of the previous row for
// its tenant (`prev_hash`) and its own `row_hash`, forming a per-tenant SHA-256 chain. Any insert,
// edit, delete or reorder breaks the chain and is caught by `verifyAuditChain`. Columns are added
// nullable so the migration is non-destructive; new appends always populate them.
const AUDIT_HASH_CHAIN = `
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS prev_hash text;
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS row_hash text;
`;

export const MIGRATIONS: readonly Migration[] = [
  { id: '0001_core_tables', sql: CORE_TABLES },
  { id: '0002_rls', sql: RLS },
  { id: '0003_subscriptions', sql: SUBSCRIPTIONS },
  { id: '0004_policy_and_audit', sql: POLICY_AND_AUDIT },
  { id: '0005_deploy_approvals', sql: DEPLOY_APPROVALS },
  { id: '0006_audit_hash_chain', sql: AUDIT_HASH_CHAIN },
];
