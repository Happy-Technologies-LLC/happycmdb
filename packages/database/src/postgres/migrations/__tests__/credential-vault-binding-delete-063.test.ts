// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-3609 migration 063 (DELETE on credential_vault_bindings) and its rollback on PGlite, run by the NOSUPERUSER table
// owner cmdb_owner with the app logins cmdb_user and cmdb_app.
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
const migrate = (name: string) => exec(`BEGIN;\n${file(name)}\nCOMMIT;`);
const up = () => migrate('063_credential_vault_binding_delete.sql');
const down = () => exec(file('rollback/063_credential_vault_binding_delete.down.sql'));
const BINDINGS = 'public.credential_vault_bindings';
const EVENTS = 'public.credential_secret_ref_events';
const LOGINS = ['cmdb_user', 'cmdb_app'];

const held = async (table: string) => {
  const rows = await Promise.all(LOGINS.map(async role => {
    const [row] = await exec(`SELECT ${['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'].map(p =>
      `has_table_privilege('${role}', '${table}', '${p}') AS "${p}"`).join(', ')}`);
    return [role, Object.keys(row).filter(privilege => row[privilege] === true)] as const;
  }));
  return Object.fromEntries(rows);
};
const both = (privileges: string[]) => ({ cmdb_user: privileges, cmdb_app: privileges });
const ledger = async () => (await exec('SELECT migration_name FROM cmdb.schema_migrations ORDER BY 1')).map(r => r.migration_name);
const asRole = async (role: string, work: () => Promise<void>) => {
  await exec(`SET ROLE ${role}`);
  try { await work(); } finally { await exec('SET ROLE cmdb_owner'); }
};

beforeAll(async () => {
  const [{ db }] = await exec('SELECT current_database() AS db');
  await exec(`CREATE ROLE cmdb_app LOGIN NOSUPERUSER NOBYPASSRLS; CREATE ROLE cmdb_user LOGIN NOSUPERUSER NOBYPASSRLS;
    CREATE ROLE cmdb_owner NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    GRANT CREATE ON DATABASE "${db}" TO cmdb_owner; GRANT CREATE ON SCHEMA public TO cmdb_owner; SET ROLE cmdb_owner;
    CREATE SCHEMA cmdb; CREATE TABLE cmdb.schema_migrations (migration_name text PRIMARY KEY);`);
  await migrate('060_credential_vault_bindings.sql');
  await exec(`INSERT INTO cmdb.schema_migrations VALUES ('060_credential_vault_bindings.sql')`);
}, 30000);
afterAll(() => host.kill());

it('applies twice and adds DELETE on the bindings only: the use audit still refuses DELETE and UPDATE', async () => {
  expect(await held(BINDINGS)).toEqual(both(['SELECT', 'INSERT', 'UPDATE']));
  await up();
  await up();
  expect(await held(BINDINGS)).toEqual(both(['SELECT', 'INSERT', 'UPDATE', 'DELETE']));
  expect(await held(EVENTS)).toEqual(both(['SELECT', 'INSERT']));
  expect(await exec(`SELECT has_table_privilege('public', '${BINDINGS}', 'DELETE') AS d`)).toEqual([{ d: false }]);
  for (const role of LOGINS) {
    await asRole(role, async () => {
      await exec(`DELETE FROM ${BINDINGS}`);
      for (const statement of [`DELETE FROM ${EVENTS}`, `UPDATE ${EVENTS} SET target = 'x'`, `TRUNCATE ${BINDINGS}`]) {
        await expect(exec(statement)).rejects.toMatchObject({ code: '42501' });
      }
    });
  }
}, 30000);

it('rolls back idempotently, revoking only DELETE and un-recording only 063, and re-applies', async () => {
  await exec(`INSERT INTO cmdb.schema_migrations VALUES ('063_credential_vault_binding_delete.sql')`);
  await down();
  await down();
  expect(await held(BINDINGS)).toEqual(both(['SELECT', 'INSERT', 'UPDATE']));
  expect(await held(EVENTS)).toEqual(both(['SELECT', 'INSERT']));
  expect(await ledger()).toEqual(['060_credential_vault_bindings.sql']);
  await up();
  expect(await held(BINDINGS)).toEqual(both(['SELECT', 'INSERT', 'UPDATE', 'DELETE']));
}, 30000);

it('is un-recorded by the 060 rollback too, and its own rollback then runs without the table', async () => {
  await exec(`INSERT INTO cmdb.schema_migrations VALUES ('063_credential_vault_binding_delete.sql')`);
  await exec(file('rollback/060_credential_vault_bindings.down.sql'));
  expect(await ledger()).toEqual([]);
  await down();
  await migrate('060_credential_vault_bindings.sql');
  await up();
  expect(await held(BINDINGS)).toEqual(both(['SELECT', 'INSERT', 'UPDATE', 'DELETE']));
}, 30000);

it('applies and rolls back where an app login does not exist', async () => {
  await exec('SET ROLE NONE');
  await exec(`DROP OWNED BY cmdb_app; DROP ROLE cmdb_app; SET ROLE cmdb_owner`);
  await up();
  await down();
  await up();
  expect(await exec(`SELECT has_table_privilege('cmdb_user', '${BINDINGS}', 'DELETE') AS d`)).toEqual([{ d: true }]);
}, 30000);
