// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-3525 migration 060 (credential_vault_bindings, credential_secret_ref_events) and its manual rollback on PGlite, run by
// the NOSUPERUSER table owner cmdb_owner with the app logins cmdb_user and cmdb_app.
import { fork } from 'child_process';
import { randomUUID } from 'crypto';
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
const up = () => exec(`BEGIN;\n${file('060_credential_vault_bindings.sql')}\nCOMMIT;`);
const down = () => exec(file('rollback/060_credential_vault_bindings.down.sql'));
const BINDINGS = 'public.credential_vault_bindings';
const EVENTS = 'public.credential_secret_ref_events';
const orgA = randomUUID();
const ENVELOPE = JSON.stringify({ v: 2, salt: 's', iv: 'i', encryptedData: 'e', authTag: 't' });

const insertBinding = (over: Record<string, string> = {}) => {
  const row: Record<string, string> = {
    organization_id: orgA, address: 'https://vault.example.test:8200', kv_mount: 'secret', role_id: 'test-role-1',
    secret_id_enc: ENVELOPE, path_prefix: `tenants/${orgA}`, created_by: 'admin-1', ...over };
  return `INSERT INTO ${BINDINGS} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).map(v => `'${v}'`).join(', ')})`;
};
const insertEvent = (over: Record<string, string> = {}) => {
  const row: Record<string, string> = {
    organization_id: orgA, credential_id: randomUUID(), collector: 'collector-1', target: 'host-1', outcome: 'resolved', ...over };
  return `INSERT INTO ${EVENTS} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).map(v => v === 'NULL' ? v : `'${v}'`).join(', ')})`;
};
const privileges = (role: string, table: string) => `SELECT ${['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'].map(p =>
  `has_table_privilege('${role}', '${table}', '${p}') AS "${p}"`).join(', ')}`;
const asRole = async <T>(role: string, work: () => Promise<T>): Promise<T> => {
  await exec(`SET ROLE ${role}`);
  try { return await work(); } finally { await exec('SET ROLE cmdb_owner'); }
};

beforeAll(async () => {
  const [{ db }] = await exec('SELECT current_database() AS db');
  await exec(`CREATE ROLE cmdb_app LOGIN NOSUPERUSER NOBYPASSRLS; CREATE ROLE cmdb_user LOGIN NOSUPERUSER NOBYPASSRLS;
    CREATE ROLE cmdb_owner NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    GRANT CREATE ON DATABASE "${db}" TO cmdb_owner; GRANT CREATE ON SCHEMA public TO cmdb_owner; SET ROLE cmdb_owner;
    CREATE SCHEMA cmdb; CREATE TABLE cmdb.schema_migrations (migration_name text PRIMARY KEY);`);
  expect(await exec('SELECT current_user AS name, rolsuper FROM pg_roles WHERE rolname = current_user'))
    .toEqual([{ name: 'cmdb_owner', rolsuper: false }]);
}, 30000);
afterAll(() => host.kill());

it('applies twice and holds no column that could carry a secret value, token or plain secret_id', async () => {
  await up();
  await up();
  const columns = async (table: string) => (await exec(`SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = '${table}' ORDER BY ordinal_position`)).map(r => r.column_name);
  expect(await columns('credential_vault_bindings')).toEqual(['organization_id', 'address', 'kv_mount', 'approle_mount', 'role_id',
    'secret_id_enc', 'path_prefix', 'created_by', 'created_at', 'updated_at']);
  expect(await columns('credential_secret_ref_events')).toEqual(['id', 'organization_id', 'credential_id', 'provider', 'path', 'field',
    'collector', 'target', 'outcome', 'reason_code', 'at']);
}, 30000);

it('gives the app logins exactly SELECT, INSERT, UPDATE on the bindings and SELECT, INSERT on the events; no DELETE, no TRUNCATE', async () => {
  for (const role of ['cmdb_user', 'cmdb_app']) {
    expect(await exec(privileges(role, BINDINGS))).toEqual([{ SELECT: true, INSERT: true, UPDATE: true, DELETE: false, TRUNCATE: false }]);
    expect(await exec(privileges(role, EVENTS))).toEqual([{ SELECT: true, INSERT: true, UPDATE: false, DELETE: false, TRUNCATE: false }]);
    await asRole(role, async () => {
      for (const statement of [`DELETE FROM ${BINDINGS}`, `TRUNCATE ${BINDINGS}`, `UPDATE ${EVENTS} SET target = 'x'`, `DELETE FROM ${EVENTS}`, `TRUNCATE ${EVENTS}`]) {
        await expect(exec(statement)).rejects.toMatchObject({ code: '42501' });
      }
    });
  }
  expect(await exec(`SELECT has_table_privilege('public', '${BINDINGS}', 'SELECT') AS b, has_table_privilege('public', '${EVENTS}', 'SELECT') AS e`))
    .toEqual([{ b: false, e: false }]);
}, 30000);

it('refuses a plain-string secret_id_enc, an unsafe path_prefix, a bad address or mount, and an outcome/reason mismatch', async () => {
  await exec(insertBinding());
  await expect(exec(insertBinding())).rejects.toThrow(/credential_vault_bindings_pkey/); // one binding per organization
  const other = randomUUID();
  const refused: Array<[string, Record<string, string>]> = [
    ['credential_vault_bindings_secret_id_enc', { organization_id: other, secret_id_enc: '"test-plain-secret-id"' }],
    ['credential_vault_bindings_secret_id_enc', { organization_id: other, secret_id_enc: '{"iv":"i"}' }],
    ['credential_vault_bindings_path_prefix', { organization_id: other, path_prefix: 'tenants/../b' }],
    ['credential_vault_bindings_path_prefix', { organization_id: other, path_prefix: '/tenants/a' }],
    ['credential_vault_bindings_path_prefix', { organization_id: other, path_prefix: 'tenants/a/' }],
    ['credential_vault_bindings_path_prefix', { organization_id: other, path_prefix: 'tenants//a' }],
    ['credential_vault_bindings_path_prefix', { organization_id: other, path_prefix: '' }],
    ['credential_vault_bindings_address', { organization_id: other, address: 'file:///etc/passwd' }],
    ['credential_vault_bindings_address', { organization_id: other, address: 'https://user@vault.example.test' }],
    ['credential_vault_bindings_address', { organization_id: other, address: 'https://vault.example.test?x=1' }],
    ['credential_vault_bindings_kv_mount', { organization_id: other, kv_mount: '../sys' }],
    ['credential_vault_bindings_approle_mount', { organization_id: other, approle_mount: 'a b' }],
    ['credential_vault_bindings_role_id_len', { organization_id: other, role_id: '' }],
  ];
  for (const [constraint, over] of refused) {
    await expect(exec(insertBinding(over))).rejects.toThrow(new RegExp(constraint));
  }
  await exec(insertEvent());
  await exec(insertEvent({ outcome: 'unresolved', reason_code: 'path_outside_prefix', provider: 'vault', path: 'tenants/b/x', field: 'password' }));
  await expect(exec(insertEvent({ outcome: 'resolved', reason_code: 'vault_not_found' }))).rejects.toThrow(/credential_secret_ref_events_reason/);
  await expect(exec(insertEvent({ outcome: 'unresolved' }))).rejects.toThrow(/credential_secret_ref_events_reason/);
  await expect(exec(insertEvent({ outcome: 'unresolved', reason_code: 'Not A Code' }))).rejects.toThrow(/reason_code/);
  await expect(exec(insertEvent({ outcome: 'denied', reason_code: 'x' }))).rejects.toThrow(/outcome/);
  await expect(exec(insertEvent({ collector: '' }))).rejects.toThrow(/credential_secret_ref_events_collector_len/);
  await expect(exec(insertEvent({ target: 'x'.repeat(257) }))).rejects.toThrow(/credential_secret_ref_events_target_len/);
  expect(await exec(`SELECT count(*)::int AS n FROM ${BINDINGS}`)).toEqual([{ n: 1 }]);
  expect(await exec(`SELECT count(*)::int AS n FROM ${EVENTS}`)).toEqual([{ n: 2 }]);
}, 30000);

it('rolls back idempotently, dropping both tables and un-recording only 060, and re-applies with the grants', async () => {
  await exec(`INSERT INTO cmdb.schema_migrations VALUES ('060_credential_vault_bindings.sql'), ('059_other.sql')`);
  await down();
  expect([await exec(`SELECT to_regclass('${BINDINGS}') AS b, to_regclass('${EVENTS}') AS e`), await exec('SELECT migration_name FROM cmdb.schema_migrations')])
    .toEqual([[{ b: null, e: null }], [{ migration_name: '059_other.sql' }]]);
  await down();
  await up();
  expect(await exec(privileges('cmdb_app', BINDINGS))).toEqual([{ SELECT: true, INSERT: true, UPDATE: true, DELETE: false, TRUNCATE: false }]);
  expect(await exec(`SELECT count(*)::int AS n FROM ${BINDINGS}`)).toEqual([{ n: 0 }]);
}, 30000);

it('aborts when a name is taken by a non-table', async () => {
  await down();
  await exec(`CREATE VIEW ${EVENTS} AS SELECT 1 AS x`);
  await expect(up()).rejects.toThrow(/HAP-3525 wrong object: credential_secret_ref_events/);
  await exec('ROLLBACK');
  await exec(`DROP VIEW ${EVENTS}`);
}, 30000);
