// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-4349 migration 066 (discovery admission switches) and its manual rollback on PGlite, run by the NOSUPERUSER table
// owner cmdb_owner with the app logins cmdb_user and cmdb_app. discovery_definitions is a stand-in with one existing row.
import { fork } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';

const host = fork(join(__dirname, '../../../../../api-server/src/rest/routes/__tests__/fixtures/pglite-host.cjs'), [],
  { serialization: 'advanced' });
let serial = 0;
const pending = new Map<number, { resolve: (rows: unknown[]) => void; reject: (error: Error) => void }>();
host.on('message', ({ id, rows, error, code }: { id: number; rows: unknown[]; error?: string; code?: string }) => {
  const reply = pending.get(id)!;
  pending.delete(id);
  if (error) reply.reject(Object.assign(new Error(error), { code }));
  else reply.resolve(rows);
});
function exec(sql: string): Promise<any[]> {
  const id = serial++;
  const { promise, resolve, reject } = Promise.withResolvers<unknown[]>();
  pending.set(id, { resolve, reject });
  host.send({ id, op: /^\s*SELECT/i.test(sql) ? 'query' : 'exec', sql, params: [] });
  return promise as Promise<any[]>;
}
const file = (name: string) => readFileSync(join(__dirname, '..', name), 'utf8');
const up = () => exec(`BEGIN;\n${file('066_discovery_admission_switches.sql')}\nCOMMIT;`);
const down = async () => {
  try {
    await exec(file('rollback/066_discovery_admission_switches.down.sql'));
  } catch (error) {
    await exec('ROLLBACK'); // as psql with ON_ERROR_STOP: the open transaction is abandoned
    throw error;
  }
};
const ORG = '11111111-1111-4111-8111-111111111111';
const TABLES = ['discovery_tenant_switches', 'discovery_switch_history', 'discovery_audit_outbox'];
const PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];

const held = async (role: string) => {
  const result: Record<string, string[]> = {};
  for (const table of TABLES) {
    const [row] = await exec(`SELECT ${PRIVILEGES.map(privilege =>
      `has_table_privilege('${role}', 'public.${table}', '${privilege}') AS "${privilege}"`).join(', ')}`);
    result[table] = PRIVILEGES.filter(privilege => row[privilege]);
  }
  return result;
};
const EXPECTED = {
  discovery_tenant_switches: ['SELECT', 'INSERT', 'UPDATE'],
  discovery_switch_history: ['SELECT', 'INSERT'],
  discovery_audit_outbox: ['SELECT', 'INSERT', 'DELETE'],
};
const tables = async () => (await exec(`SELECT table_name FROM information_schema.tables
  WHERE table_schema = 'public' AND table_name LIKE 'discovery\\_%' ORDER BY table_name`)).map(row => row.table_name);
const columns = async () => (await exec(`SELECT column_name FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'discovery_definitions' ORDER BY ordinal_position`)).map(row => row.column_name);
const ledger = async () => (await exec('SELECT migration_name FROM cmdb.schema_migrations ORDER BY 1'))
  .map(row => row.migration_name);
const record = () => exec(`INSERT INTO cmdb.schema_migrations VALUES ('066_discovery_admission_switches.sql')`);
const definitions = () => exec('SELECT id, name FROM public.discovery_definitions');

beforeAll(async () => {
  const [{ db }] = await exec('SELECT current_database() AS db');
  await exec(`CREATE ROLE cmdb_app LOGIN NOSUPERUSER NOBYPASSRLS; CREATE ROLE cmdb_user LOGIN NOSUPERUSER NOBYPASSRLS;
    CREATE ROLE cmdb_owner NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    GRANT CREATE ON DATABASE "${db}" TO cmdb_owner; GRANT CREATE ON SCHEMA public TO cmdb_owner; SET ROLE cmdb_owner;
    CREATE SCHEMA cmdb; CREATE TABLE cmdb.schema_migrations (migration_name text PRIMARY KEY);
    CREATE TYPE public.audit_entity_type AS ENUM ('CI', 'RELATIONSHIP');
    CREATE TABLE public.discovery_definitions (id text PRIMARY KEY, name text NOT NULL);
    INSERT INTO public.discovery_definitions VALUES ('existing', 'before 066');
    INSERT INTO cmdb.schema_migrations VALUES ('065_other.sql');`);
}, 30000);
afterAll(() => host.kill());

it('applies twice; existing rows are not schedule-enabled and the enum gains DISCOVERY', async () => {
  await up();
  await up();
  await record();
  expect(await exec('SELECT * FROM public.discovery_definitions')).toEqual([{ id: 'existing', name: 'before 066',
    schedule_enabled: false, schedule_enabled_by: null, schedule_enabled_at: null, approved_revision: null }]);
  expect(await tables()).toEqual(
    ['discovery_audit_outbox', 'discovery_definitions', 'discovery_switch_history', 'discovery_tenant_switches']);
  expect(await exec(`SELECT 'DISCOVERY'::public.audit_entity_type::text AS value`)).toEqual([{ value: 'DISCOVERY' }]);
}, 30000);

it('gives both app logins exactly the step 1 privileges, and PUBLIC none', async () => {
  for (const role of ['cmdb_user', 'cmdb_app']) expect(await held(role)).toEqual(EXPECTED);
  expect(await exec(`SELECT count(*)::int AS n FROM information_schema.role_table_grants
    WHERE grantee = 'PUBLIC' AND table_name LIKE 'discovery\\_%'`)).toEqual([{ n: 0 }]);
}, 30000);

it('rollback refuses while the outbox holds a stop, and changes nothing', async () => {
  await exec(`INSERT INTO public.discovery_audit_outbox (actor, organization_id, action, entity_id)
    VALUES ('platform', '${ORG}', 'organization.disable', '${ORG}')`);
  await expect(down()).rejects.toThrow(/066 rollback: discovery_audit_outbox holds unappended stops/);
  expect(await tables()).toHaveLength(4);
  expect(await columns()).toContain('approved_revision');
  expect(await ledger()).toContain('066_discovery_admission_switches.sql');
  expect(await exec('SELECT count(*)::int AS n FROM public.discovery_audit_outbox')).toEqual([{ n: 1 }]);
}, 30000);

it('on an empty outbox removes the tables, columns and ledger row, keeps the definitions, and re-applies', async () => {
  await exec('DELETE FROM public.discovery_audit_outbox');
  await down();
  await down();
  expect(await tables()).toEqual(['discovery_definitions']);
  expect(await columns()).toEqual(['id', 'name']);
  expect(await ledger()).toEqual(['065_other.sql']);
  expect(await definitions()).toEqual([{ id: 'existing', name: 'before 066' }]);

  await up();
  expect(await held('cmdb_app')).toEqual(EXPECTED);
  expect(await exec('SELECT schedule_enabled FROM public.discovery_definitions')).toEqual([{ schedule_enabled: false }]);
}, 30000);
