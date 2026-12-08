// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-1448 migration 059 (ai_receipt_index) and its manual rollback on PGlite, run by the NOSUPERUSER table owner cmdb_owner
// with the app logins cmdb_user and cmdb_app. The app logins may SELECT and INSERT only; the owner may DELETE (a rebuild).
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
const up = () => exec(`BEGIN;\n${file('059_ai_receipt_index.sql')}\nCOMMIT;`);
const down = () => exec(file('rollback/059_ai_receipt_index.down.sql'));
const TABLE = 'public.ai_receipt_index';
const orgA = randomUUID();
const orgB = randomUUID();
const DIGEST = `sha256:${'a'.repeat(64)}`;

const insert = (org: string, id: string, over: Record<string, string> = {}) => {
  const row: Record<string, string> = {
    organization_id: org, receipt_id: id, request_id: 'req-1', service_id: 'svc-1', release_digest: DIGEST, run_id: 'run-1',
    outcome_status: 'allowed', signed_by: 'signer-1', signed_at: '2026-12-01T00:00:00Z', projection_as_of: '2026-12-02T00:00:00Z', ...over };
  return `INSERT INTO ${TABLE} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).map(v => v === 'NULL' ? v : `'${v}'`).join(', ')})`;
};
const privileges = (role: string) => `SELECT ${['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'].map(p =>
  `has_table_privilege('${role}', '${TABLE}', '${p}') AS "${p}"`).join(', ')}`;
const asRole = async <T>(role: string, work: () => Promise<T>): Promise<T> => {
  await exec(`SET ROLE ${role}`);
  try { return await work(); } finally { await exec('SET ROLE cmdb_owner'); }
};
const countFor = (org: string) => `SELECT count(*)::int AS n FROM ${TABLE} WHERE organization_id = '${org}'`;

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

it('applies twice and holds exactly the ten columns: no receipt body, prev_receipt_hash, config_digest or signer key', async () => {
  await up();
  await up();
  const columns = (await exec(`SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'ai_receipt_index' ORDER BY ordinal_position`)).map(r => r.column_name);
  expect(columns).toEqual(['organization_id', 'receipt_id', 'request_id', 'service_id', 'release_digest', 'run_id', 'outcome_status',
    'signed_by', 'signed_at', 'projection_as_of']);
  expect(await exec(`SELECT indexdef FROM pg_indexes WHERE tablename = 'ai_receipt_index' AND indexname = 'ai_receipt_index_org_signed_at'`))
    .toEqual([{ indexdef: expect.stringContaining('(organization_id, signed_at)') }]);
}, 30000);

it('keeps one row per (organization, receipt) and refuses each invalid value', async () => {
  await exec(insert(orgA, 'rcpt-1'));
  await expect(exec(insert(orgA, 'rcpt-1'))).rejects.toThrow(/ai_receipt_index_pkey/);
  await exec(insert(orgB, 'rcpt-1')); // the same receipt id of another organization is another row
  await exec(`${insert(orgA, 'rcpt-1', { run_id: 'other' })} ON CONFLICT (organization_id, receipt_id) DO NOTHING`);
  expect(await exec(`SELECT run_id FROM ${TABLE} WHERE organization_id = '${orgA}'`)).toEqual([{ run_id: 'run-1' }]);
  const refused: Array<[string, string, Record<string, string>]> = [
    ['ai_receipt_index_release_digest', 'r2', { release_digest: `sha256:${'A'.repeat(64)}` }],
    ['ai_receipt_index_release_digest', 'r2', { release_digest: `sha256:${'a'.repeat(63)}` }],
    ['ai_receipt_index_outcome_status', 'r2', { outcome_status: 'Allowed' }],
    ['ai_receipt_index_outcome_status', 'r2', { outcome_status: 'a'.repeat(33) }],
    ['ai_receipt_index_receipt_id_len', '', {}],
    ['ai_receipt_index_receipt_id_len', 'x'.repeat(257), {}],
    ['ai_receipt_index_request_id_len', 'r2', { request_id: '' }],
    ['ai_receipt_index_service_id_len', 'r2', { service_id: 'x'.repeat(257) }],
    ['ai_receipt_index_run_id_len', 'r2', { run_id: '' }],
    ['ai_receipt_index_signed_by_len', 'r2', { signed_by: '' }],
    ['signed_at', 'r2', { signed_at: 'NULL' }],
    ['projection_as_of', 'r2', { projection_as_of: 'NULL' }],
  ];
  for (const [constraint, id, over] of refused) {
    await expect(exec(insert(orgA, id, over))).rejects.toThrow(new RegExp(constraint));
  }
  expect(await exec(countFor(orgA))).toEqual([{ n: 1 }]);
}, 30000);

it('gives both app logins SELECT and INSERT only; an UPDATE, DELETE or TRUNCATE as a login is a permission error', async () => {
  for (const role of ['cmdb_user', 'cmdb_app']) {
    expect(await exec(privileges(role))).toEqual([{ SELECT: true, INSERT: true, UPDATE: false, DELETE: false, TRUNCATE: false }]);
    await asRole(role, async () => {
      await exec(insert(orgA, `by-${role}`));
      for (const statement of [`UPDATE ${TABLE} SET run_id = 'x'`, `DELETE FROM ${TABLE}`, `TRUNCATE ${TABLE}`]) {
        await expect(exec(statement)).rejects.toMatchObject({ code: '42501' });
      }
    });
  }
  expect(await exec(`SELECT has_table_privilege('public', '${TABLE}', 'SELECT') AS via_public`)).toEqual([{ via_public: false }]);
}, 30000);

it('lets the owner delete one organization\'s rows for a rebuild and leaves the other organization\'s', async () => {
  const before = (await exec(countFor(orgB)))[0].n;
  expect((await exec(countFor(orgA)))[0].n).toBeGreaterThan(0);
  await exec(`DELETE FROM ${TABLE} WHERE organization_id = '${orgA}'`);
  expect(await exec(countFor(orgA))).toEqual([{ n: 0 }]);
  expect(await exec(countFor(orgB))).toEqual([{ n: before }]);
}, 30000);

it('rolls back idempotently, un-recording only 059, and re-applies with the grants', async () => {
  await exec(`INSERT INTO cmdb.schema_migrations VALUES ('059_ai_receipt_index.sql'), ('058_other.sql')`);
  await down();
  expect([await exec(`SELECT to_regclass('${TABLE}') AS t`), await exec('SELECT migration_name FROM cmdb.schema_migrations')])
    .toEqual([[{ t: null }], [{ migration_name: '058_other.sql' }]]);
  await down();
  await up();
  expect(await exec(privileges('cmdb_app'))).toEqual([{ SELECT: true, INSERT: true, UPDATE: false, DELETE: false, TRUNCATE: false }]);
  expect(await exec(`SELECT count(*)::int AS n FROM ${TABLE}`)).toEqual([{ n: 0 }]);
}, 30000);

it('aborts when the name is taken by a non-table', async () => {
  await down();
  await exec(`CREATE VIEW ${TABLE} AS SELECT 1 AS x`);
  await expect(up()).rejects.toThrow(/HAP-1448 wrong object: ai_receipt_index/);
  await exec('ROLLBACK');
  await exec(`DROP VIEW ${TABLE}`);
}, 30000);
