/**
 * HAP-1575 item 1: the Build01 staging compose makes the API refuse a privileged PostgreSQL login by default.
 *
 * The compose file is interpolated the way Compose does for two deploy environments, and the api-server's
 * REQUIRE_NON_SUPERUSER_DB is fed to the real requireNonSuperuser / checkDbRole:
 *  - nothing set: enforcement on, a superuser login is refused;
 *  - the documented rollback pair (POSTGRES_APP_USER=cmdb_user with REQUIRE_NON_SUPERUSER_DB=false): enforcement off, the API starts.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { parse } from 'yaml';

import { checkDbRole, requireNonSuperuser, type DbRolePool } from '../../../packages/api-server/src/db-role-guard';

jest.mock('@cmdb/common', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const COMPOSE_FILE = resolve(__dirname, '../../../deploy/build01-staging.compose.yml');

// Fake values only; the compose requires them to be set.
const REQUIRED = {
  POSTGRES_PASSWORD: 'test-password-1',
  POSTGRES_APP_PASSWORD: 'test-app-password-1',
  NEO4J_PASSWORD: 'test-password-1',
  JWT_SECRET: 'test-jwt-secret',
  JWT_ISSUER: 'test-issuer',
  JWT_AUDIENCE: 'test-audience',
  ENCRYPTION_KEY: 'test-encryption-key',
  AUDIT_CHAIN_KEY: 'test-audit-chain-key',
  STAGING_PUBLIC_URL: 'https://staging.invalid',
};

// `$$` is a literal `$`; `${NAME}`, `${NAME:-default}` and `${NAME:?message}` as Compose does (unset or empty uses the default).
function interpolate(value: string, env: Record<string, string>): string {
  return value.replace(/\$\$|\$\{(\w+)(?::([-?])([^}]*))?\}/g, (match, name?: string, op?: string, rest?: string) => {
    if (match === '$$') return '$';
    const set = env[name!];
    if (set !== undefined && set !== '') return set;
    if (op === '-') return rest!;
    if (op === '?') throw new Error(`${name} is required: ${rest}`);
    return '';
  });
}

/** The api-server environment of the compose file rendered for a deploy environment. */
function apiEnvironment(env: Record<string, string>): Record<string, string> {
  const full = { ...REQUIRED, ...env };
  const doc = parse(readFileSync(COMPOSE_FILE, 'utf8')) as { services: Record<string, { environment: Record<string, unknown> }> };
  return Object.fromEntries(
    Object.entries(doc.services['api-server'].environment).map(([key, value]) => [key, interpolate(String(value), full)]));
}

const DEFAULT_ENV = apiEnvironment({});
const ROLLBACK_ENV = apiEnvironment({ POSTGRES_APP_USER: 'cmdb_user', REQUIRE_NON_SUPERUSER_DB: 'false' });

/** A pool whose one probe row is a superuser login, as the rollback login cmdb_user reads. */
function superuserPool(): DbRolePool {
  const row = {
    current_user: 'cmdb_user', session_user: 'cmdb_user', rolsuper: true, rolbypassrls: true,
    session_user_privileged: true, can_set_privileged_role: true, session_authorization_masked: false,
    dangerous_builtin_role_member: false, createrole_escalation: false, replication_escalation: true,
  };
  const client = {
    query: jest.fn(async (text: string) => (text === 'SHOW server_version_num'
      ? { rows: [{ server_version_num: '160000' }] }
      : text.startsWith('SELECT') ? { rows: [row] } : { rows: [] })),
    release: jest.fn(),
  };
  return { connect: jest.fn(async () => client as never) };
}

describe('staging compose api-server REQUIRE_NON_SUPERUSER_DB', () => {
  test('nothing set: enforced, so a superuser login is refused at startup', async () => {
    expect(DEFAULT_ENV['POSTGRES_USER']).toBe('cmdb_app');
    expect(DEFAULT_ENV['REQUIRE_NON_SUPERUSER_DB']).toBe('true');
    expect(requireNonSuperuser(DEFAULT_ENV)).toBe(true);
    await expect(checkDbRole(superuserPool(), DEFAULT_ENV)).rejects.toThrow(
      'REQUIRE_NON_SUPERUSER_DB=true: PostgreSQL login role "cmdb_user"');
  });

  test('the rollback pair (cmdb_user with the flag false): not enforced, the API starts as the superuser', async () => {
    expect(ROLLBACK_ENV['POSTGRES_USER']).toBe('cmdb_user');
    expect(ROLLBACK_ENV['REQUIRE_NON_SUPERUSER_DB']).toBe('false');
    expect(requireNonSuperuser(ROLLBACK_ENV)).toBe(false);
    await expect(checkDbRole(superuserPool(), ROLLBACK_ENV)).resolves.toBeUndefined();
  });

  test('the rollback login without the flag keeps the default and is refused (the loud failure)', async () => {
    const env = apiEnvironment({ POSTGRES_APP_USER: 'cmdb_user' });
    expect(env['POSTGRES_USER']).toBe('cmdb_user');
    await expect(checkDbRole(superuserPool(), env)).rejects.toThrow('refusing to start');
  });
});
