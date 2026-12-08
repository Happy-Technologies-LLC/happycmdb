// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1448 (AAI S5): the per-tenant C6 receipt index sync and its rebuild. Real credential store, ai_sync_cursors and
 * ai_receipt_index (migrations 047 and 059) on PGlite as the app login cmdb_user (the rebuild runs as the table owner
 * cmdb_owner, the way the operator's migration-owner login would). HIVE is a 127.0.0.1 server serving the real C6 envelope
 * {items, next_cursor, as_of}, one tenant per bearer token, honoring `since` as a lower bound on signed_at, and recording
 * each request. Its pages hold 2 items unless a test says otherwise.
 */
import { fork } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { join } from 'path';

const A = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const NONE = 'cccccccc-cccc-4ccc-cccc-cccccccccccc';
const TOKEN_A = `fake-c6-token-a-${randomBytes(12).toString('hex')}`;
const TOKEN_B = `fake-c6-token-b-${randomBytes(12).toString('hex')}`;
Object.assign(process.env, {
  JWT_SECRET: randomBytes(32).toString('hex'), AUDIT_CHAIN_KEY: randomBytes(32).toString('hex'),
  CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  NEO4J_URI: 'bolt://127.0.0.1:1', NEO4J_USERNAME: 'unused', NEO4J_PASSWORD: 'unused',
  POSTGRES_HOST: '127.0.0.1', POSTGRES_DB: 'unused', POSTGRES_USER: 'unused', POSTGRES_PASSWORD: 'unused',
  REDIS_HOST: '127.0.0.1', KAFKA_CLIENT_ID: 'unused', KAFKA_GROUP_ID: 'unused',
});
const host = fork(join(__dirname, 'fixtures/pglite-host.cjs'), [], { serialization: 'advanced' });
let serial = 0;
const pending = new Map<number, PromiseWithResolvers<{ rows: Record<string, any>[]; rowCount: number }>>();
host.on('message', ({ id, rows, rowCount, error, code }: { id: number; rows: Record<string, any>[]; rowCount?: number;
  error?: string; code?: string }) => {
  const call = pending.get(id)!;
  pending.delete(id);
  if (error) call.reject(Object.assign(new Error(error), { code }));
  else call.resolve({ rows, rowCount: rowCount || rows.length });
});
/** Every statement sent to PGlite, in order, with the pool connection it came from ('pool' for Pool.query). */
const statements: Array<{ conn: string; text: string }> = [];
let connections = 0;
function mockSql(text: string, params: unknown[] = [], op: 'query' | 'exec' = 'query', conn = 'pool') {
  const id = serial++;
  statements.push({ conn, text });
  const call = Promise.withResolvers<{ rows: Record<string, any>[]; rowCount: number }>();
  pending.set(id, call);
  host.send({ id, op, sql: text, params });
  return call.promise;
}
jest.mock('pg', () => {
  const actual = jest.requireActual('pg');
  class Pool {
    options = {};
    on() { return this; }
    query(text: string, params?: unknown[]) { return mockSql(text, params); }
    async connect() {
      const conn = `conn-${++connections}`;
      return { query: (text: string, params?: unknown[]) => mockSql(text, params, 'query', conn), release: () => undefined };
    }
    async end() { return undefined; }
  }
  return { ...actual, Pool, default: { ...actual, Pool } };
});
jest.mock('@cmdb/database/bullmq/queue-manager', () => ({}));

import { getEncryptionService } from '@cmdb/common';
import { getPostgresClient, UnifiedCredentialService } from '@cmdb/database';
import { C6Client, c6Origin } from '../../../../../discovery-engine/src/ai-sync/c6-client';
import { C6_MAX_PAGES, C6_OVERLAP_MS } from '../../../../../discovery-engine/src/ai-sync/c6-receipt-run';
import { C6_TENANT_JOB, enqueueC6ReceiptSyncs, syncC6Receipts } from '../../../../../discovery-engine/src/ai-sync/c6-receipt-sync';
import { startAISyncC6 } from '../../../../../discovery-engine/src/workers/ai-sync-c6.worker';
import { main as rebuild } from '../../../scripts/rebuild-ai-receipt-index';
import { APP_LOGIN, ENTER_APP_LOGIN_SQL, asTableOwner, createLoginRolesSql } from './fixtures/app-login';

const rows = async (text: string, params: unknown[] = []) => (await mockSql(text, params)).rows;
const digest = (hex: string) => `sha256:${hex.repeat(64)}`;

interface Item extends Record<string, unknown> { receipt_id: string; signed_at: string }
/** A C6 item exactly as `docs/GOVERNED_DISPATCH.md` lists it: thirteen fields, plus whatever `extra` adds. */
function item(tenant: string, n: string, signedAt: string, extra: Record<string, unknown> = {}): Item {
  return { receipt_id: `rcpt-${tenant.slice(0, 1)}-${n}`, request_id: `req-${n}`, tenant_id: tenant, service_id: 'svc-support',
    release_digest: digest('a'), config_digest: digest('5'), decision_id: `dec-${n}`, run_id: `run-${n}`, outcome_status: 'allowed',
    tier: 'T2', enforcement_version: 3, signer: 'hive-signer-1', signed_at: signedAt, ...extra };
}

const hive = {
  asOf: '2026-12-05T00:00:00Z', pageSize: 2, loop: false,
  tenants: new Map<string, string>(),
  receipts: new Map<string, Item[]>(),
  hits: [] as Array<{ since: string | null; cursor: string | null }>,
  /** Overrides the answer to a request: a status code, or undefined for the normal answer. */
  status: undefined as undefined | ((cursor: string | null) => number | undefined),
};
const server: Server = createServer((req, res) => {
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const url = new URL(req.url!, 'http://hive.invalid');
  const tenant = hive.tenants.get((req.headers.authorization ?? '').replace(/^Bearer /, ''));
  const cursor = url.searchParams.get('cursor');
  hive.hits.push({ since: url.searchParams.get('since'), cursor });
  if (tenant === undefined) return send(401, { error: 'unauthenticated' });
  if (url.pathname !== '/v1/projection/receipts') return send(404, { error: 'not_found' });
  const forced = hive.status?.(cursor);
  if (forced !== undefined) return send(forced, { error: 'forced' });
  if (hive.loop) return send(200, { items: [], next_cursor: `${tenant}:0`, as_of: hive.asOf });
  let offset = 0;
  if (cursor !== null) {
    const match = /^(.+):(\d+)$/.exec(cursor); // bound to the tenant: a foreign or altered cursor is 404
    if (!match || match[1] !== tenant) return send(404, { error: 'not_found' });
    offset = Number(match[2]);
  }
  const since = url.searchParams.get('since');
  const window = (hive.receipts.get(tenant) ?? []).filter(r => since === null || Date.parse(r.signed_at) >= Date.parse(since));
  const more = offset + hive.pageSize < window.length;
  return send(200, { items: window.slice(offset, offset + hive.pageSize), next_cursor: more ? `${tenant}:${offset + hive.pageSize}` : null, as_of: hive.asOf });
});
let baseUrl = '';
const sync = (org: string) => syncC6Receipts(org, { pool: getPostgresClient().pool, baseUrl });
const append = (tenant: string, ...items: Item[]) => hive.receipts.set(tenant, [...(hive.receipts.get(tenant) ?? []), ...items]);
const held = async (org: string) => (await rows('SELECT receipt_id FROM ai_receipt_index WHERE organization_id = $1 ORDER BY receipt_id', [org])).map(r => r['receipt_id']);
const cursor = async (org: string) => {
  const [row] = await rows(`SELECT cursor, as_of, last_error_code FROM ai_sync_cursors WHERE organization_id = $1 AND stream = 'c6_receipts'`, [org]);
  return row === undefined ? undefined : { cursor: row['cursor'], asOf: row['as_of']?.toISOString() ?? null, code: row['last_error_code'] };
};
const everyColumn = (org: string) => rows('SELECT * FROM ai_receipt_index WHERE organization_id = $1 ORDER BY receipt_id', [org]);

beforeAll(async () => {
  const migrations = join(__dirname, '../../../../../database/src/postgres/migrations');
  const sql = (file: string) => readFileSync(join(migrations, file), 'utf8');
  const [{ db }] = (await mockSql('SELECT current_database() AS db')).rows;
  const credentials = readFileSync(join(migrations, '001_complete_schema.sql'), 'utf8')
    .match(/CREATE TABLE IF NOT EXISTS credentials \([\s\S]*?\n\);/)![0];
  await mockSql(`${createLoginRolesSql(db)}
    ${credentials}
    ALTER TABLE credentials ADD COLUMN organization_id UUID;
    GRANT SELECT ON credentials TO cmdb_user;
    BEGIN;\n${sql('047_ai_sync_cursors.sql')}\nCOMMIT;
    BEGIN;\n${sql('059_ai_receipt_index.sql')}\nCOMMIT;`, [], 'exec');
  // Each organization holds its own hive-c6 bearer principal; the token names its tenant in HIVE.
  for (const [org, token] of [[A, TOKEN_A], [B, TOKEN_B]] as const) {
    await mockSql(`INSERT INTO credentials (name, protocol, scope, credentials, tags, created_by, organization_id)
      VALUES ($3, 'bearer', 'api', $1::jsonb, ARRAY['hive-c6'], 'admin', $2)`,
    [JSON.stringify(getEncryptionService().encrypt(JSON.stringify({ token }))), org, `hive c6 ${org.slice(0, 1)}`]);
    hive.tenants.set(token, org);
  }
  await mockSql(ENTER_APP_LOGIN_SQL, [], 'exec');
  // The sync runs as a non-superuser that owns no table (so the missing UPDATE and DELETE grants are real).
  expect(await rows(`SELECT current_user AS name, rolsuper, (SELECT count(*)::int FROM pg_tables WHERE tableowner = current_user) AS owned
    FROM pg_roles WHERE rolname = current_user`)).toEqual([{ name: APP_LOGIN, rolsuper: false, owned: 0 }]);
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60000);
afterAll(async () => {
  host.kill();
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
});

const T1 = '2026-12-01T10:00:00Z';
const T2 = '2026-12-02T10:00:00Z';
const T3 = '2026-12-03T10:00:00Z';

it('1: T\'s sync stores exactly T\'s three receipts with projection_as_of, and none of T2\'s', async () => {
  append(A, item(A, '1', T1), item(A, '2', T2), item(A, '3', T3));
  append(B, item(B, '1', T1));
  hive.hits.length = 0;
  await expect(sync(A)).resolves.toEqual({ success: true, inserted: 3, seen: 3 });
  expect(hive.hits[0]).toEqual({ since: null, cursor: null }); // nothing held yet, so no since
  expect(await held(A)).toEqual(['rcpt-a-1', 'rcpt-a-2', 'rcpt-a-3']);
  expect(await held(B)).toEqual([]);
  const stored = await everyColumn(A);
  expect(stored.map(r => r['projection_as_of'].toISOString())).toEqual(Array(3).fill('2026-12-05T00:00:00.000Z'));
  expect(stored.every(r => r['organization_id'] === A)).toBe(true);
  expect(stored[0]).toEqual({ organization_id: A, receipt_id: 'rcpt-a-1', request_id: 'req-1', service_id: 'svc-support',
    release_digest: digest('a'), run_id: 'run-1', outcome_status: 'allowed', signed_by: 'hive-signer-1', signed_at: new Date(T1),
    projection_as_of: new Date('2026-12-05T00:00:00Z') });
  await expect(sync(B)).resolves.toMatchObject({ success: true, inserted: 1 });
  expect([await held(A), await held(B)]).toEqual([['rcpt-a-1', 'rcpt-a-2', 'rcpt-a-3'], ['rcpt-b-1']]);
  expect(await cursor(A)).toEqual({ cursor: new Date(T3).toISOString(), asOf: new Date(T3).toISOString(), code: null });
});

it('2: a second run adds nothing and edits nothing; a fourth receipt adds exactly one row', async () => {
  const before = await everyColumn(A);
  hive.asOf = '2026-12-06T00:00:00Z';
  await expect(sync(A)).resolves.toMatchObject({ success: true, inserted: 0 });
  expect(await everyColumn(A)).toEqual(before); // projection_as_of of a held row is not refreshed either
  append(A, item(A, '4', '2026-12-04T10:00:00Z'));
  await expect(sync(A)).resolves.toMatchObject({ success: true, inserted: 1 });
  expect(await held(A)).toEqual(['rcpt-a-1', 'rcpt-a-2', 'rcpt-a-3', 'rcpt-a-4']);
  expect(await held(B)).toEqual(['rcpt-b-1']);
});

it('3: a resume asks since = max held signed_at - 24 h, and a late receipt inside the window is stored once', async () => {
  const watermark = Date.parse('2026-12-04T10:00:00Z');
  expect((await cursor(A))?.asOf).toBe(new Date(watermark).toISOString());
  const late = item(A, '5', '2026-12-03T12:00:00Z'); // appended last, signed before the max held, inside the window
  append(A, late);
  hive.hits.length = 0;
  await expect(sync(A)).resolves.toEqual({ success: true, inserted: 1, seen: 3 }); // r3, r4 and the late one are re-read
  const since = new Date(watermark - C6_OVERLAP_MS).toISOString();
  expect(C6_OVERLAP_MS).toBe(24 * 60 * 60 * 1000);
  expect(hive.hits.map(h => h.since)).toEqual([since, since]); // both pages of the run carry it
  expect(await held(A)).toContain('rcpt-a-5');
  await expect(sync(A)).resolves.toMatchObject({ success: true, inserted: 0 });
  expect((await held(A)).filter(id => id === 'rcpt-a-5')).toHaveLength(1);
});

it('4: a 404 on a cursor mid-run keeps the stored watermark and records c6_not_found; the next good run clears it', async () => {
  hive.pageSize = 5;
  append(A, ...['6', '7', '8', '9'].map((n, i) => item(A, n, `2026-12-0${5 + i}T10:00:00Z`)));
  const before = await cursor(A);
  hive.status = at => (at === null ? undefined : 404);
  await expect(sync(A)).resolves.toMatchObject({ success: false });
  // The first page's new rows stay (the insert is idempotent) but the watermark did not move with them.
  expect(await held(A)).toEqual(expect.arrayContaining(['rcpt-a-6', 'rcpt-a-7']));
  expect(await cursor(A)).toEqual({ ...before, code: 'c6_not_found' });
  hive.status = undefined;
  await expect(sync(A)).resolves.toMatchObject({ success: true });
  expect(await held(A)).toEqual(expect.arrayContaining(['rcpt-a-8', 'rcpt-a-9']));
  expect(await cursor(A)).toEqual({ cursor: '2026-12-08T10:00:00.000Z', asOf: '2026-12-08T10:00:00.000Z', code: null });
  hive.pageSize = 2;
});

it('5a: a 401 records c6_unauthenticated and stores nothing; a missing credential records c6_no_credential', async () => {
  const tokens = [...hive.tenants];
  hive.tenants.clear();
  const rowsBefore = await everyColumn(A);
  await expect(sync(A)).resolves.toMatchObject({ success: false, inserted: 0 });
  expect((await cursor(A))?.code).toBe('c6_unauthenticated');
  expect(await everyColumn(A)).toEqual(rowsBefore);
  tokens.forEach(([token, tenant]) => hive.tenants.set(token, tenant));
  await expect(sync(NONE)).resolves.toEqual({ success: false, inserted: 0, seen: 0 });
  expect(await cursor(NONE)).toMatchObject({ code: 'c6_no_credential' });
  await expect(sync(A)).resolves.toMatchObject({ success: true });
  expect((await cursor(A))?.code).toBeNull();
});

it('5b: only the allow-listed fields leave the client, a foreign tenant_id on an item is never read, and nothing secret is returned or stored', async () => {
  const extra = item(A, 'x', '2026-12-09T10:00:00Z', { tenant_id: B, prev_receipt_hash: digest('9'), signature: 'fake-signature-bytes',
    receipt_body: { secret: 'fake-body' } });
  append(A, extra);
  const listed = await new C6Client(baseUrl, TOKEN_A).listReceipts({ since: '2026-12-09T00:00:00Z' });
  expect(Object.keys(listed.items[0]!).sort()).toEqual(['outcome_status', 'receipt_id', 'release_digest', 'request_id', 'run_id',
    'service_id', 'signed_at', 'signed_by']);
  const result = await sync(A);
  expect(result).toMatchObject({ success: true, inserted: 1 });
  expect(await held(B)).toEqual(['rcpt-b-1']); // the item's tenant_id (B) did not move it
  expect(JSON.stringify(await everyColumn(A))).not.toMatch(/fake-signature-bytes|fake-body|prev_receipt_hash|config_digest/);
  expect(JSON.stringify(result)).not.toContain(TOKEN_A);
  expect(JSON.stringify(result)).not.toContain(baseUrl);
});

it('5c: an item with a malformed digest records c6_invalid_response and stores nothing from its page', async () => {
  hive.pageSize = 5; // the new receipts and the bad one share the first page
  append(A, item(A, 'ok1', '2026-12-10T10:00:00Z'), item(A, 'bad', '2026-12-10T11:00:00Z', { release_digest: 'sha256:XYZ' }),
    item(A, 'ok2', '2026-12-10T12:00:00Z'));
  const before = await cursor(A);
  await expect(sync(A)).resolves.toMatchObject({ success: false });
  expect((await held(A)).filter(id => /ok1|bad|ok2/.test(id))).toEqual([]);
  expect(await cursor(A)).toEqual({ ...before, code: 'c6_invalid_response' });
  hive.receipts.set(A, hive.receipts.get(A)!.filter(r => !/ok1|bad|ok2/.test(r.receipt_id)));
  hive.pageSize = 2;
  await expect(sync(A)).resolves.toMatchObject({ success: true });
});

it('5d: a cursor that never ends stops at C6_MAX_PAGES, keeps the watermark and records c6_page_limit', async () => {
  const before = await cursor(A);
  hive.loop = true;
  hive.hits.length = 0;
  await expect(sync(A)).resolves.toMatchObject({ success: false });
  hive.loop = false;
  expect(hive.hits).toHaveLength(C6_MAX_PAGES);
  expect(await cursor(A)).toEqual({ ...before, code: 'c6_page_limit' });
  await expect(sync(A)).resolves.toMatchObject({ success: true });
});

it('5e: c6Origin accepts http(s) without userinfo only; startAISyncC6 starts nothing otherwise; the fan-out enqueues the organizations holding a principal', async () => {
  expect([c6Origin(undefined), c6Origin(''), c6Origin('ftp://hive.example'), c6Origin('https://user:pass@hive.example/x'), c6Origin('https://hive.example/api')])
    .toEqual([null, null, null, null, 'https://hive.example']);
  await expect(startAISyncC6(undefined)).resolves.toBeNull();
  await expect(startAISyncC6('ftp://hive.example')).resolves.toBeNull();
  const queued: unknown[][] = [];
  await expect(enqueueC6ReceiptSyncs({ add: (async (...args: unknown[]) => { queued.push(args); }) as never },
    new UnifiedCredentialService(getPostgresClient().pool))).resolves.toBe(2);
  expect(queued.map(([name, data]) => [name, data])).toEqual([[C6_TENANT_JOB, { organizationId: A }], [C6_TENANT_JOB, { organizationId: B }]]);
});

// --- the rebuild (scenario 3 and its atomicity) -------------------------------------------------------------------------
const sha = (ids: string[]) => createHash('sha256').update([...ids].sort().join('\n')).digest('hex');
const rebuildEnv = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  CMDB_RECEIPT_REBUILD_POSTGRES_HOST: '127.0.0.1', CMDB_RECEIPT_REBUILD_POSTGRES_PORT: '5432', CMDB_RECEIPT_REBUILD_POSTGRES_DB: 'cmdb',
  CMDB_RECEIPT_REBUILD_POSTGRES_USER: 'cmdb_owner', CMDB_RECEIPT_REBUILD_POSTGRES_PASSWORD: 'test-password-1',
  CREDENTIAL_ENCRYPTION_KEY: process.env['CREDENTIAL_ENCRYPTION_KEY'], HIVE_C6_URL: baseUrl, ...over });
/** Runs the rebuild CLI's `main` with the single PGlite connection switched to the migration owner. */
const runRebuild = (argv: string[], env = rebuildEnv()) => asTableOwner(text => mockSql(text, [], 'exec'), async () => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await rebuild(argv, env, { stdout: line => out.push(line), stderr: line => err.push(line) });
  return { code, out, err, json: out.length === 1 ? JSON.parse(out[0]!) : undefined };
});

it('6: the rebuild for T deletes T\'s rows and cursor, resyncs, and leaves every column except projection_as_of identical and T2 untouched', async () => {
  await sync(A);
  const ids = await held(A) as string[];
  expect(ids.length).toBeGreaterThan(6);
  const [rowsA, rowsB, cursorA, cursorB] = [await everyColumn(A), await everyColumn(B), await cursor(A), await cursor(B)];
  const dry = await runRebuild(['--organization', A]);
  expect([dry.code, dry.json]).toEqual([0, { mode: 'dry-run', organizationId: A, rows: ids.length, sha256: sha(ids) }]);
  expect(dry.out).toHaveLength(1);
  expect(await everyColumn(A)).toEqual(rowsA); // a dry run deletes nothing
  // A wrong --sha256 exits 2 and changes nothing.
  const wrong = await runRebuild(['--organization', A, '--apply', '--operator', 'ops-1', '--sha256', sha(ids.slice(1))]);
  expect([wrong.code, wrong.out]).toEqual([2, []]);
  expect([await everyColumn(A), await cursor(A)]).toEqual([rowsA, cursorA]);

  hive.asOf = '2026-12-12T00:00:00Z';
  hive.hits.length = 0;
  const applied = await runRebuild(['--organization', A, '--apply', '--operator', 'ops-1', '--sha256', sha(ids)]);
  expect(applied.code).toBe(0);
  expect(applied.json).toEqual({ mode: 'apply', operator: 'ops-1', organizationId: A, before: { rows: ids.length, sha256: sha(ids) },
    after: { rows: ids.length, sha256: sha(ids) }, identicalExceptProjectionAsOf: true, missing: 0, added: 0, changed: 0 });
  expect(hive.hits[0]).toEqual({ since: null, cursor: null }); // the cursor was deleted, so the resync starts from the beginning
  const rebuilt = await everyColumn(A);
  expect(rebuilt.map(({ projection_as_of, ...rest }) => rest)).toEqual(rowsA.map(({ projection_as_of, ...rest }) => rest));
  expect(rebuilt.every(r => r['projection_as_of'].toISOString() === '2026-12-12T00:00:00.000Z')).toBe(true); // it was resynced
  expect(await cursor(A)).toEqual({ ...cursorA, code: null });
  expect([await everyColumn(B), await cursor(B)]).toEqual([rowsB, cursorB]);
  // Nothing printed names the token, the key, the URL or the password.
  const printed = JSON.stringify([applied.out, applied.err, dry.err, wrong.err]);
  for (const secret of [TOKEN_A, TOKEN_B, process.env['CREDENTIAL_ENCRYPTION_KEY']!, baseUrl, 'test-password-1']) expect(printed).not.toContain(secret);
  // C6 grew since: the difference is reported, not an error.
  append(A, item(A, 'z', '2026-12-11T10:00:00Z'));
  const grown = await runRebuild(['--organization', A, '--apply', '--operator', 'ops-1', '--sha256', sha(ids)]);
  expect(grown.json).toMatchObject({ before: { rows: ids.length }, after: { rows: ids.length + 1 }, identicalExceptProjectionAsOf: false, missing: 0, added: 1, changed: 0 });
});

it('7: a rebuild whose resync fails rolls back on one connection: T\'s rows and cursor stay, exit 1, code c6_unavailable', async () => {
  const ids = await held(A) as string[];
  const [rowsA, cursorA] = [await everyColumn(A), await cursor(A)];
  expect(ids.length).toBeGreaterThan(hive.pageSize); // there is a second page to fail on
  hive.status = at => (at === null ? undefined : 500);
  statements.length = 0;
  const failed = await runRebuild(['--organization', A, '--apply', '--operator', 'ops-1', '--sha256', sha(ids)]);
  hive.status = undefined;
  expect([failed.code, failed.out]).toEqual([1, []]);
  expect(failed.err.join('\n')).toContain('c6_unavailable');
  expect([await everyColumn(A), await cursor(A)]).toEqual([rowsA, cursorA]);
  // One BEGIN ... ROLLBACK on one connection holds the deletes and the sync's inserts and writes no COMMIT.
  const begin = statements.findIndex(s => s.text === 'BEGIN');
  const end = statements.findIndex((s, i) => i > begin && (s.text === 'ROLLBACK' || s.text === 'COMMIT'));
  const inside = statements.slice(begin, end + 1);
  expect(inside.at(-1)!.text).toBe('ROLLBACK');
  expect(new Set(inside.map(s => s.conn)).size).toBe(1);
  expect(inside[0]!.conn).not.toBe('pool');
  const texts = inside.map(s => s.text);
  expect(texts.findIndex(t => t.startsWith('DELETE FROM ai_receipt_index'))).toBeGreaterThan(0);
  expect(texts.findIndex(t => t.startsWith('DELETE FROM ai_sync_cursors'))).toBeGreaterThan(0);
  expect(texts.findIndex(t => t.startsWith('INSERT INTO ai_receipt_index'))).toBeGreaterThan(
    texts.findIndex(t => t.startsWith('DELETE FROM ai_receipt_index')));
  expect(statements.slice(end + 1).some(s => s.text === 'COMMIT')).toBe(false);
});
