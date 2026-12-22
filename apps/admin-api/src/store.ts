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
  type TenantRow,
  type TenantExport,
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
  };
}
