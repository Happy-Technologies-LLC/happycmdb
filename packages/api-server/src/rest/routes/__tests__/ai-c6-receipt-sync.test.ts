// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1448 (AAI S5) and HAP-3699: the per-tenant C6 receipt index sync, its saved page cursor and its rebuild. Real
 * credential store, ai_sync_cursors and ai_receipt_index (migrations 047 and 059) on PGlite as the app login cmdb_user (the
 * rebuild runs as the table owner cmdb_owner, the way the operator's migration-owner login would). HIVE is a 127.0.0.1
 * server serving the real C6 envelope {items, next_cursor, as_of}, one tenant per bearer token, honoring `since` as a
 * lower bound on signed_at, and recording each request. Its pages hold 2 items unless a test says otherwise.
 *
 * Every test makes its own organization(s) and token (`makeOrg`) and `beforeEach` resets every HIVE knob, so a test runs
 * and fails alone (`-t 'T01:'`).
 */
import { fork } from 'child_process';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { join } from 'path';

Object.assign(process.env, {
  JWT_SECRET: randomBytes(32).toString('hex'), AUDIT_CHAIN_KEY: randomBytes(32).toString('hex'),
  CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  NEO4J_URI: 'bolt://127.0.0.1:1', NEO4J_USERNAME: 'unused', NEO4J_PASSWORD: 'unused',
  POSTGRES_HOST: '127.0.0.1', POSTGRES_DB: 'unused', POSTGRES_USER: 'unused', POSTGRES_PASSWORD: 'unused',
  REDIS_HOST: '127.0.0.1', KAFKA_CLIENT_ID: 'unused', KAFKA_GROUP_ID: 'unused',
});
jest.setTimeout(120000);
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

import { codedProcessor, getEncryptionService } from '@cmdb/common';
import { AIReceiptIndex, AISyncCursors, getPostgresClient, UnifiedCredentialService } from '@cmdb/database';
import { C6Client, C6_MAX_RESPONSE_BYTES, c6Origin } from '../../../../../discovery-engine/src/ai-sync/c6-client';
import { C6_MAX_PAGES, C6_OVERLAP_MAX_PAGES, C6_OVERLAP_MS, runC6ReceiptSync } from '../../../../../discovery-engine/src/ai-sync/c6-receipt-run';
import { AI_SYNC_C6_QUEUE, C6_TENANT_JOB, enqueueC6ReceiptSyncs, syncC6Receipts } from '../../../../../discovery-engine/src/ai-sync/c6-receipt-sync';
import { C6_RESULT_SHAPES, createC6Handler, startAISyncC6 } from '../../../../../discovery-engine/src/workers/ai-sync-c6.worker';
import { main as rebuild } from '../../../scripts/rebuild-ai-receipt-index';
import { APP_LOGIN, ENTER_APP_LOGIN_SQL, asTableOwner, createLoginRolesSql } from './fixtures/app-login';

const rows = async (text: string, params: unknown[] = []) => (await mockSql(text, params)).rows;
const digest = (hex: string) => `sha256:${hex.repeat(64)}`;
const iso = (ms: number) => new Date(ms).toISOString();

interface Item extends Record<string, unknown> { receipt_id: string; signed_at: string }
/** A C6 item exactly as `docs/GOVERNED_DISPATCH.md` lists it: thirteen fields, plus whatever `extra` adds. */
function item(tenant: string, n: string, signedAt: string, extra: Record<string, unknown> = {}): Item {
  return { receipt_id: `rcpt-${tenant.slice(0, 8)}-${n}`, request_id: `req-${n}`, tenant_id: tenant, service_id: 'svc-support',
    release_digest: digest('a'), config_digest: digest('5'), decision_id: `dec-${n}`, run_id: `run-${n}`, outcome_status: 'allowed',
    tier: 'T2', enforcement_version: 3, signer: 'hive-signer-1', signed_at: signedAt, ...extra };
}

const HIVE_DEFAULTS = {
  asOf: '2026-12-05T00:00:00Z', pageSize: 2, loop: false,
  /** Overrides the answer to a request: a status code, or undefined for the normal answer. */
  status: undefined as undefined | ((cursor: string | null) => number | undefined),
  /** A 200 answer whose body is padded to this many bytes. */
  bodyBytes: undefined as undefined | number,
};
const hive = {
  ...HIVE_DEFAULTS,
  tenants: new Map<string, string>(),
  receipts: new Map<string, Item[]>(),
  hits: [] as Array<{ since: string | null; cursor: string | null }>,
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
  if (hive.bodyBytes !== undefined) return send(200, { items: [], next_cursor: null, as_of: hive.asOf, pad: 'x'.repeat(hive.bodyBytes) });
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
/** The stored cursor row: the raw `cursor` column (`walk:<page cursor>` while a walk is open), the watermark and the code. */
const cursor = async (org: string) => {
  const [row] = await rows(`SELECT cursor, as_of, last_error_code FROM ai_sync_cursors WHERE organization_id = $1 AND stream = 'c6_receipts'`, [org]);
  return row === undefined ? undefined : { cursor: row['cursor'] as string | null, asOf: (row['as_of']?.toISOString() ?? null) as string | null,
    code: row['last_error_code'] as string | null };
};
const savedWalk = async (org: string) => {
  const stored = (await cursor(org))?.cursor ?? null;
  return stored?.startsWith('walk:') ? stored.slice('walk:'.length) : null;
};
const everyColumn = (org: string) => rows('SELECT * FROM ai_receipt_index WHERE organization_id = $1 ORDER BY receipt_id', [org]);

/** An organization of its own: a random id, its hive-c6 credential row and its tenant in the fake HIVE. */
async function makeOrg() {
  const org = randomUUID();
  const token = `fake-c6-token-${randomBytes(12).toString('hex')}`;
  await asTableOwner(text => mockSql(text, [], 'exec'), () => mockSql(`INSERT INTO credentials (name, protocol, scope, credentials, tags, created_by, organization_id)
    VALUES ($3, 'bearer', 'api', $1::jsonb, ARRAY['hive-c6'], 'admin', $2)`,
  [JSON.stringify(getEncryptionService().encrypt(JSON.stringify({ token }))), org, `hive c6 ${org}`]));
  hive.tenants.set(token, org);
  return { org, token };
}

const BASE = Date.parse('2026-12-01T00:00:00Z');
const MINUTE = 60_000;
/** `count` receipts of `org` in HIVE, signed one minute apart from `start`; ids are zero-padded so their order is stable. */
function seed(org: string, count: number, start = 0): Item[] {
  const items = Array.from({ length: count }, (_, i) => item(org, String(start + i).padStart(4, '0'), iso(BASE + (start + i) * MINUTE)));
  append(org, ...items);
  return items;
}

/**
 * An organization holding C6_OVERLAP_MAX_PAGES + 10 receipts with their watermark, and one newer receipt in HIVE that is not
 * held yet. HIVE pages by 1, so the 24 h overlap holds more than C6_OVERLAP_MAX_PAGES pages before the new receipt.
 */
async function overlapFixture() {
  const made = await makeOrg();
  const heldCount = C6_OVERLAP_MAX_PAGES + 10;
  seed(made.org, heldCount);
  hive.pageSize = 100;
  await expect(sync(made.org)).resolves.toEqual({ success: true, inserted: heldCount, seen: heldCount });
  hive.pageSize = 1;
  const [latest] = seed(made.org, 1, heldCount);
  const watermark = BASE + (heldCount - 1) * MINUTE;
  expect((await cursor(made.org))?.asOf).toBe(iso(watermark));
  return { ...made, heldCount, latest: latest!, watermark, since: iso(watermark - C6_OVERLAP_MS) };
}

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
beforeEach(() => {
  Object.assign(hive, HIVE_DEFAULTS);
  hive.hits.length = 0;
});

const T1 = '2026-12-01T10:00:00Z';
const T2 = '2026-12-02T10:00:00Z';
const T3 = '2026-12-03T10:00:00Z';

// --- the saved page cursor -----------------------------------------------------------------------------------------------

it('T01: a first sync stops at C6_MAX_PAGES with its cursor saved and no watermark; the next run resumes from it and ends the walk', async () => {
  const { org } = await makeOrg();
  const total = C6_MAX_PAGES + 5;
  const items = seed(org, total);
  hive.pageSize = 1;
  await expect(sync(org)).resolves.toEqual({ success: true, inserted: C6_MAX_PAGES, seen: C6_MAX_PAGES });
  expect(hive.hits).toHaveLength(C6_MAX_PAGES);
  expect(hive.hits.every(h => h.since === null)).toBe(true);
  const saved = await savedWalk(org);
  expect(saved).not.toBeNull();
  expect(await cursor(org)).toEqual({ cursor: `walk:${saved}`, asOf: null, code: 'c6_page_limit' });

  hive.hits.length = 0;
  await expect(sync(org)).resolves.toEqual({ success: true, inserted: 5, seen: 5 });
  expect(hive.hits[0]).toEqual({ since: null, cursor: saved }); // the first request resumes
  expect(hive.hits).toHaveLength(5);
  expect(await held(org)).toEqual(items.map(i => i.receipt_id));
  const after = await cursor(org);
  expect(after).toEqual({ cursor: items.at(-1)!.signed_at, asOf: items.at(-1)!.signed_at, code: null });
  expect(await savedWalk(org)).toBeNull();
});

it('T02: a steady-state walk over more than C6_OVERLAP_MAX_PAGES overlap pages stops with its cursor saved and the watermark kept; later runs resume until the new receipt is stored', async () => {
  const { org, heldCount, latest, watermark, since } = await overlapFixture();
  hive.hits.length = 0;
  await expect(sync(org)).resolves.toEqual({ success: true, inserted: 0, seen: C6_OVERLAP_MAX_PAGES });
  expect(hive.hits).toHaveLength(C6_OVERLAP_MAX_PAGES);
  const saved = await savedWalk(org);
  expect(saved).not.toBeNull();
  expect(await cursor(org)).toEqual({ cursor: `walk:${saved}`, asOf: iso(watermark), code: 'c6_overlap_capped' });
  expect(await held(org)).toHaveLength(heldCount);

  hive.hits.length = 0;
  for (let run = 0; run < 5 && (await savedWalk(org)) !== null; run++) {
    const before = hive.hits.length;
    await expect(sync(org)).resolves.toMatchObject({ success: true });
    expect(hive.hits[before]!.cursor).not.toBeNull(); // each run of the walk starts from the saved cursor
  }
  expect(hive.hits[0]!.cursor).toBe(saved);
  expect(hive.hits.every(h => h.since === since)).toBe(true); // every request of the walk carries the same since
  expect((await held(org)).filter(id => id === latest.receipt_id)).toHaveLength(1);
  expect(await held(org)).toHaveLength(heldCount + 1);
  expect(await cursor(org)).toEqual({ cursor: iso(Date.parse(latest.signed_at)), asOf: iso(Date.parse(latest.signed_at)), code: null });
});

it('T03: runC6ReceiptSync returns success with c6_page_limit on a first sync and c6_overlap_capped with a watermark, after exactly the bound', async () => {
  expect(C6_OVERLAP_MAX_PAGES).toBeLessThan(C6_MAX_PAGES);
  const pool = getPostgresClient().pool;
  const stores = { receipts: new AIReceiptIndex(pool), cursors: new AISyncCursors(pool) };
  const first = await makeOrg();
  hive.loop = true;
  await expect(runC6ReceiptSync(stores, first.org, first.token, baseUrl)).resolves.toEqual({ success: true, inserted: 0, seen: 0, code: 'c6_page_limit' });
  expect(hive.hits).toHaveLength(C6_MAX_PAGES);
  expect((await cursor(first.org))?.code).toBe('c6_page_limit');

  const steady = await makeOrg();
  seed(steady.org, 3);
  hive.loop = false;
  await expect(runC6ReceiptSync(stores, steady.org, steady.token, baseUrl)).resolves.toMatchObject({ success: true, inserted: 3 });
  const watermark = (await cursor(steady.org))!.asOf;
  expect(watermark).toBe(iso(BASE + 2 * MINUTE));
  hive.loop = true;
  hive.hits.length = 0;
  await expect(runC6ReceiptSync(stores, steady.org, steady.token, baseUrl)).resolves.toEqual({ success: true, inserted: 0, seen: 0, code: 'c6_overlap_capped' });
  expect(hive.hits).toHaveLength(C6_OVERLAP_MAX_PAGES);
  expect(await cursor(steady.org)).toMatchObject({ asOf: watermark, code: 'c6_overlap_capped' });
});

it('T04: an expired saved cursor restarts the same walk with the same since; a 404 on a cursor from the same run is still a failed run', async () => {
  const expired = await overlapFixture();
  hive.hits.length = 0;
  await sync(expired.org); // capped: the cursor is saved
  const saved = await savedWalk(expired.org);
  expect(saved).not.toBeNull();
  hive.status = at => (at === saved ? 404 : undefined);
  hive.hits.length = 0;
  await expect(sync(expired.org)).resolves.toMatchObject({ success: true });
  expect(hive.hits[0]).toEqual({ since: expired.since, cursor: saved });
  expect(hive.hits[1]).toEqual({ since: expired.since, cursor: null }); // the same since, no cursor
  // The restarted walk reads the overlap from its start again: it reaches the overlap cap again and saves a fresh cursor.
  expect(await cursor(expired.org)).toMatchObject({ asOf: iso(expired.watermark), code: 'c6_overlap_capped' });
  hive.status = undefined;
  for (let run = 0; run < 5 && (await savedWalk(expired.org)) !== null; run++) await sync(expired.org);
  expect(hive.hits.every(h => h.since === expired.since)).toBe(true);
  expect(await held(expired.org)).toHaveLength(expired.heldCount + 1);
  expect(await cursor(expired.org)).toMatchObject({ asOf: iso(Date.parse(expired.latest.signed_at)), code: null });
  expect(await savedWalk(expired.org)).toBeNull();

  hive.status = undefined;
  const hard = await overlapFixture();
  await sync(hard.org);
  const before = await cursor(hard.org);
  expect(before).toMatchObject({ asOf: iso(hard.watermark), code: 'c6_overlap_capped' });
  hive.status = at => (at === null ? undefined : 404);
  await expect(sync(hard.org)).resolves.toMatchObject({ success: false });
  expect(await cursor(hard.org)).toEqual({ ...before, code: 'c6_not_found' });
});

it('T05: a 500 on the resumed run keeps the rows, the watermark and the saved cursor; the next good run completes', async () => {
  const { org } = await makeOrg();
  const items = seed(org, C6_MAX_PAGES + 5);
  hive.pageSize = 1;
  await sync(org);
  const heldAfterCap = await held(org);
  const before = await cursor(org);
  expect(heldAfterCap).toHaveLength(C6_MAX_PAGES);
  hive.status = at => (at === null ? undefined : 500);
  await expect(sync(org)).resolves.toEqual({ success: false, inserted: 0, seen: 0 });
  expect(await held(org)).toEqual(heldAfterCap);
  expect(await cursor(org)).toEqual({ ...before, code: 'c6_unavailable' });
  hive.status = undefined;
  await expect(sync(org)).resolves.toEqual({ success: true, inserted: 5, seen: 5 });
  expect(await held(org)).toEqual(items.map(i => i.receipt_id));
  expect(await cursor(org)).toMatchObject({ asOf: items.at(-1)!.signed_at, code: null });
  expect(await savedWalk(org)).toBeNull();
});

// --- the rebuild -----------------------------------------------------------------------------------------------------------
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
/** The statements from the transaction's BEGIN to its COMMIT or ROLLBACK. */
function transactionStatements() {
  const begin = statements.findIndex(s => s.text === 'BEGIN');
  const end = statements.findIndex((s, i) => i > begin && (s.text === 'ROLLBACK' || s.text === 'COMMIT'));
  return statements.slice(begin, end + 1);
}

it('T06: the rebuild of an organization with more than C6_MAX_PAGES receipts completes through the saved cursor in one transaction', async () => {
  const { org } = await makeOrg();
  const items = seed(org, C6_MAX_PAGES + 5);
  hive.pageSize = 1;
  await sync(org);
  await sync(org);
  const ids = await held(org) as string[];
  expect(ids).toEqual(items.map(i => i.receipt_id));
  const [rowsBefore, cursorBefore] = [await everyColumn(org), await cursor(org)];
  hive.asOf = '2026-12-12T00:00:00Z';
  hive.hits.length = 0;
  statements.length = 0;
  const applied = await runRebuild(['--organization', org, '--apply', '--operator', 'ops-1', '--sha256', sha(ids)]);
  expect([applied.code, applied.err]).toEqual([0, []]);
  expect(applied.json).toEqual({ mode: 'apply', operator: 'ops-1', organizationId: org, before: { rows: ids.length, sha256: sha(ids) },
    after: { rows: ids.length, sha256: sha(ids) }, identicalExceptProjectionAsOf: true, missing: 0, added: 0, changed: 0 });
  expect(hive.hits).toHaveLength(C6_MAX_PAGES + 5);
  expect(hive.hits[0]).toEqual({ since: null, cursor: null });
  expect(hive.hits[C6_MAX_PAGES]!.cursor).not.toBeNull(); // the second run resumed from the saved cursor
  expect((await everyColumn(org)).map(({ projection_as_of, ...rest }) => rest)).toEqual(rowsBefore.map(({ projection_as_of, ...rest }) => rest));
  expect(await cursor(org)).toEqual({ ...cursorBefore, code: null });
  expect(await savedWalk(org)).toBeNull();
  const texts = statements.map(s => s.text);
  expect([texts.filter(t => t === 'BEGIN').length, texts.filter(t => t === 'COMMIT').length, texts.filter(t => t === 'ROLLBACK').length]).toEqual([1, 1, 0]);
  const inside = transactionStatements();
  expect(inside.at(-1)!.text).toBe('COMMIT');
  expect(new Set(inside.map(s => s.conn)).size).toBe(1);
  expect(inside[0]!.conn).not.toBe('pool');
});

it('T07: a rebuild against a HIVE that never ends its listing rolls back with c6_page_limit after exactly C6_MAX_PAGES requests', async () => {
  const { org } = await makeOrg();
  seed(org, 5);
  await sync(org);
  const ids = await held(org) as string[];
  expect(ids).toHaveLength(5);
  const [rowsBefore, cursorBefore] = [await everyColumn(org), await cursor(org)];
  hive.loop = true;
  hive.hits.length = 0;
  statements.length = 0;
  const failed = await runRebuild(['--organization', org, '--apply', '--operator', 'ops-1', '--sha256', sha(ids)]);
  expect([failed.code, failed.out]).toEqual([1, []]);
  expect(failed.err.join('\n')).toContain('c6_page_limit');
  expect(hive.hits).toHaveLength(C6_MAX_PAGES);
  expect([await everyColumn(org), await cursor(org)]).toEqual([rowsBefore, cursorBefore]);
  const inside = transactionStatements();
  expect(inside.at(-1)!.text).toBe('ROLLBACK');
  expect(statements.some(s => s.text === 'COMMIT')).toBe(false);
});

// --- the tenant job result -------------------------------------------------------------------------------------------------

it('T08: the tenant job processor returns exactly { success, inserted, seen } for a failed, a capped and a successful run', async () => {
  const processor = codedProcessor(AI_SYNC_C6_QUEUE, C6_RESULT_SHAPES, createC6Handler({ add: jest.fn() } as never, baseUrl));
  const job = (data: unknown, name = C6_TENANT_JOB) => ({ name, data }) as never;
  const failing = await makeOrg();
  seed(failing.org, 3);
  hive.status = () => 500;
  await expect(processor(job({ organizationId: failing.org }))).resolves.toEqual({ success: false, inserted: 0, seen: 0 });
  await expect(syncC6Receipts(failing.org, { pool: getPostgresClient().pool, baseUrl })).resolves.toEqual({ success: false, inserted: 0, seen: 0 });
  hive.status = undefined;

  const capped = await makeOrg();
  seed(capped.org, C6_MAX_PAGES + 5);
  hive.pageSize = 1;
  const cappedResult = await processor(job({ organizationId: capped.org }));
  expect(cappedResult).toEqual({ success: true, inserted: C6_MAX_PAGES, seen: C6_MAX_PAGES });
  expect(Object.keys(cappedResult as object).sort()).toEqual(['inserted', 'seen', 'success']);
  expect((await cursor(capped.org))?.code).toBe('c6_page_limit');

  hive.pageSize = 2;
  const done = await processor(job({ organizationId: failing.org }));
  expect(done).toEqual({ success: true, inserted: 3, seen: 3 });
  expect(Object.keys(await syncC6Receipts(failing.org, { pool: getPostgresClient().pool, baseUrl })).sort()).toEqual(['inserted', 'seen', 'success']);

  await expect(processor(job({ organizationId: 'not-a-uuid' }))).rejects.toMatchObject({ message: 'ERR_VALIDATION' });
  await expect(processor(job({ organizationId: failing.org, extra: 1 }))).rejects.toMatchObject({ message: 'ERR_VALIDATION' });
});

// --- the client ------------------------------------------------------------------------------------------------------------

it('T09: C6Client maps 429 to c6_unavailable, 400 to c6_invalid_response and 401 to c6_unauthenticated', async () => {
  const { token } = await makeOrg();
  const client = new C6Client(baseUrl, token);
  const outcome = async (status: number) => {
    hive.status = () => status;
    return client.listReceipts().then(() => 'ok', (error: { code?: string }) => error.code);
  };
  expect([await outcome(429), await outcome(400), await outcome(401), await outcome(404), await outcome(503)])
    .toEqual(['c6_unavailable', 'c6_invalid_response', 'c6_unauthenticated', 'c6_not_found', 'c6_unavailable']);
});

it('T10: a response body over the size limit is c6_invalid_response and stores nothing', async () => {
  const { org, token } = await makeOrg();
  hive.bodyBytes = C6_MAX_RESPONSE_BYTES + 1024;
  await expect(new C6Client(baseUrl, token).listReceipts()).rejects.toMatchObject({ code: 'c6_invalid_response' });
  await expect(sync(org)).resolves.toEqual({ success: false, inserted: 0, seen: 0 });
  expect(await held(org)).toEqual([]);
  expect((await cursor(org))?.code).toBe('c6_invalid_response');
  hive.bodyBytes = 1024; // a body under the limit is read
  await expect(sync(org)).resolves.toMatchObject({ success: true });
});

it('T11: every statement a sync sends to ai_receipt_index or ai_sync_cursors runs in its own transaction after SET LOCAL lock_timeout; the credential lookup does not', async () => {
  const { org } = await makeOrg();
  seed(org, 3);
  statements.length = 0;
  await expect(sync(org)).resolves.toMatchObject({ success: true, inserted: 3 });
  const touched = statements.flatMap((s, i) => /\b(?:ai_receipt_index|ai_sync_cursors)\b/.test(s.text) ? [i] : []);
  expect(touched.length).toBeGreaterThanOrEqual(3);
  for (const i of touched) {
    const [before2, before1, statement, after] = [statements[i - 2], statements[i - 1], statements[i], statements[i + 1]];
    expect(statement!.conn).not.toBe('pool');
    expect([before2?.text, before1?.text, after?.text]).toEqual(['BEGIN', "SET LOCAL lock_timeout = '5s'", 'COMMIT']);
    expect([before2?.conn, before1?.conn, after?.conn]).toEqual([statement!.conn, statement!.conn, statement!.conn]);
  }
  const credential = statements.filter(s => /\bFROM credentials\b/i.test(s.text));
  expect(credential.length).toBeGreaterThan(0);
  expect(credential.every(s => s.conn === 'pool')).toBe(true);
});

// --- the sync's other contracts (each with its own organizations) -----------------------------------------------------------

it('E1: T\'s sync stores exactly T\'s three receipts with projection_as_of, and none of T2\'s', async () => {
  const t = await makeOrg();
  const t2 = await makeOrg();
  append(t.org, item(t.org, '1', T1), item(t.org, '2', T2), item(t.org, '3', T3));
  append(t2.org, item(t2.org, '1', T1));
  await expect(sync(t.org)).resolves.toEqual({ success: true, inserted: 3, seen: 3 });
  expect(hive.hits[0]).toEqual({ since: null, cursor: null }); // nothing held yet, so no since
  const ids = ['1', '2', '3'].map(n => `rcpt-${t.org.slice(0, 8)}-${n}`);
  expect(await held(t.org)).toEqual(ids);
  expect(await held(t2.org)).toEqual([]);
  const stored = await everyColumn(t.org);
  expect(stored.map(r => r['projection_as_of'].toISOString())).toEqual(Array(3).fill('2026-12-05T00:00:00.000Z'));
  expect(stored.every(r => r['organization_id'] === t.org)).toBe(true);
  expect(stored[0]).toEqual({ organization_id: t.org, receipt_id: ids[0], request_id: 'req-1', service_id: 'svc-support',
    release_digest: digest('a'), run_id: 'run-1', outcome_status: 'allowed', signed_by: 'hive-signer-1', signed_at: new Date(T1),
    projection_as_of: new Date('2026-12-05T00:00:00Z') });
  await expect(sync(t2.org)).resolves.toMatchObject({ success: true, inserted: 1 });
  expect([await held(t.org), await held(t2.org)]).toEqual([ids, [`rcpt-${t2.org.slice(0, 8)}-1`]]);
  expect(await cursor(t.org)).toEqual({ cursor: new Date(T3).toISOString(), asOf: new Date(T3).toISOString(), code: null });
});

it('E2: a second run adds nothing and edits nothing; a fourth receipt adds exactly one row', async () => {
  const { org } = await makeOrg();
  append(org, item(org, '1', T1), item(org, '2', T2), item(org, '3', T3));
  await sync(org);
  const before = await everyColumn(org);
  hive.asOf = '2026-12-06T00:00:00Z';
  await expect(sync(org)).resolves.toMatchObject({ success: true, inserted: 0 });
  expect(await everyColumn(org)).toEqual(before); // projection_as_of of a held row is not refreshed either
  append(org, item(org, '4', '2026-12-04T10:00:00Z'));
  await expect(sync(org)).resolves.toMatchObject({ success: true, inserted: 1 });
  expect(await held(org)).toHaveLength(4);
});

it('E3: a resume asks since = max held signed_at - 24 h, and a late receipt inside the window is stored once', async () => {
  const { org } = await makeOrg();
  append(org, item(org, '1', T1), item(org, '2', T2), item(org, '3', T3), item(org, '4', '2026-12-04T10:00:00Z'));
  await sync(org);
  const watermark = Date.parse('2026-12-04T10:00:00Z');
  expect((await cursor(org))?.asOf).toBe(iso(watermark));
  const late = item(org, '5', '2026-12-03T12:00:00Z'); // appended last, signed before the max held, inside the window
  append(org, late);
  hive.hits.length = 0;
  await expect(sync(org)).resolves.toEqual({ success: true, inserted: 1, seen: 3 }); // r3, r4 and the late one are re-read
  const since = iso(watermark - C6_OVERLAP_MS);
  expect(C6_OVERLAP_MS).toBe(24 * 60 * 60 * 1000);
  expect(hive.hits.map(h => h.since)).toEqual([since, since]); // both pages of the run carry it
  expect(await held(org)).toContain(late.receipt_id);
  await expect(sync(org)).resolves.toMatchObject({ success: true, inserted: 0 });
  expect((await held(org)).filter(id => id === late.receipt_id)).toHaveLength(1);
});

it('E4: a 404 on a cursor mid-run keeps the stored watermark and records c6_not_found; the next good run clears it', async () => {
  const { org } = await makeOrg();
  append(org, item(org, '1', T1), item(org, '2', T2), item(org, '3', T3), item(org, '4', '2026-12-04T10:00:00Z'));
  await sync(org);
  hive.pageSize = 5;
  const added = ['6', '7', '8', '9'].map((n, i) => item(org, n, `2026-12-0${5 + i}T10:00:00Z`));
  append(org, ...added);
  const before = await cursor(org);
  hive.status = at => (at === null ? undefined : 404);
  await expect(sync(org)).resolves.toMatchObject({ success: false });
  // The first page's new rows stay (the insert is idempotent) but the watermark did not move with them.
  expect(await held(org)).toEqual(expect.arrayContaining(added.slice(0, 2).map(i => i.receipt_id)));
  expect(await cursor(org)).toEqual({ ...before, code: 'c6_not_found' });
  hive.status = undefined;
  await expect(sync(org)).resolves.toMatchObject({ success: true });
  expect(await held(org)).toEqual(expect.arrayContaining(added.map(i => i.receipt_id)));
  expect(await cursor(org)).toEqual({ cursor: '2026-12-08T10:00:00.000Z', asOf: '2026-12-08T10:00:00.000Z', code: null });
});

it('E5a: a 401 records c6_unauthenticated and stores nothing; a missing credential records c6_no_credential', async () => {
  const { org } = await makeOrg();
  append(org, item(org, '1', T1), item(org, '2', T2));
  await sync(org);
  const rowsBefore = await everyColumn(org);
  hive.status = () => 401;
  await expect(sync(org)).resolves.toMatchObject({ success: false, inserted: 0 });
  expect((await cursor(org))?.code).toBe('c6_unauthenticated');
  expect(await everyColumn(org)).toEqual(rowsBefore);
  hive.status = undefined;
  const none = randomUUID();
  await expect(sync(none)).resolves.toEqual({ success: false, inserted: 0, seen: 0 });
  expect(await cursor(none)).toMatchObject({ code: 'c6_no_credential' });
  await expect(sync(org)).resolves.toMatchObject({ success: true });
  expect((await cursor(org))?.code).toBeNull();
});

it('E5b: only the allow-listed fields leave the client, a foreign tenant_id on an item is never read, and nothing secret is returned or stored', async () => {
  const a = await makeOrg();
  const b = await makeOrg();
  append(b.org, item(b.org, '1', T1));
  await sync(b.org);
  const extra = item(a.org, 'x', '2026-12-09T10:00:00Z', { tenant_id: b.org, prev_receipt_hash: digest('9'), signature: 'fake-signature-bytes',
    receipt_body: { secret: 'fake-body' } });
  append(a.org, extra);
  const listed = await new C6Client(baseUrl, a.token).listReceipts({ since: '2026-12-09T00:00:00Z' });
  expect(Object.keys(listed.items[0]!).sort()).toEqual(['outcome_status', 'receipt_id', 'release_digest', 'request_id', 'run_id',
    'service_id', 'signed_at', 'signed_by']);
  const result = await sync(a.org);
  expect(result).toMatchObject({ success: true, inserted: 1 });
  expect(await held(b.org)).toEqual([`rcpt-${b.org.slice(0, 8)}-1`]); // the item's tenant_id (B) did not move it
  expect(JSON.stringify(await everyColumn(a.org))).not.toMatch(/fake-signature-bytes|fake-body|prev_receipt_hash|config_digest/);
  expect(JSON.stringify(result)).not.toContain(a.token);
  expect(JSON.stringify(result)).not.toContain(baseUrl);
});

it('E5c: an item with a malformed digest records c6_invalid_response and stores nothing from its page', async () => {
  const { org } = await makeOrg();
  append(org, item(org, '1', T1), item(org, '2', T2));
  await sync(org);
  hive.pageSize = 5; // the new receipts and the bad one share the first page
  append(org, item(org, 'ok1', '2026-12-10T10:00:00Z'), item(org, 'bad', '2026-12-10T11:00:00Z', { release_digest: 'sha256:XYZ' }),
    item(org, 'ok2', '2026-12-10T12:00:00Z'));
  const before = await cursor(org);
  await expect(sync(org)).resolves.toMatchObject({ success: false });
  expect((await held(org)).filter(id => /ok1|bad|ok2/.test(id))).toEqual([]);
  expect(await cursor(org)).toEqual({ ...before, code: 'c6_invalid_response' });
  hive.receipts.set(org, hive.receipts.get(org)!.filter(r => !/ok1|bad|ok2/.test(r.receipt_id)));
  await expect(sync(org)).resolves.toMatchObject({ success: true });
});

it('E5d: a cursor that never ends is a soft stop: success, the watermark kept, the progress code recorded and cleared by the next good run', async () => {
  const { org } = await makeOrg();
  append(org, item(org, '1', T1), item(org, '2', T2));
  await sync(org);
  const before = await cursor(org);
  hive.loop = true;
  hive.hits.length = 0;
  await expect(sync(org)).resolves.toEqual({ success: true, inserted: 0, seen: 0 });
  expect(hive.hits).toHaveLength(C6_OVERLAP_MAX_PAGES);
  expect(await cursor(org)).toMatchObject({ asOf: before!.asOf, code: 'c6_overlap_capped' });
  hive.loop = false;
  await expect(sync(org)).resolves.toMatchObject({ success: true });
  expect(await cursor(org)).toMatchObject({ code: null });
  expect(await savedWalk(org)).toBeNull();
});

it('E5e: c6Origin accepts http(s) without userinfo only; startAISyncC6 starts nothing otherwise; the fan-out enqueues the organizations holding a principal', async () => {
  expect([c6Origin(undefined), c6Origin(''), c6Origin('ftp://hive.example'), c6Origin('https://user:pass@hive.example/x'), c6Origin('https://hive.example/api')])
    .toEqual([null, null, null, null, 'https://hive.example']);
  await expect(startAISyncC6(undefined)).resolves.toBeNull();
  await expect(startAISyncC6('ftp://hive.example')).resolves.toBeNull();
  const [a, b] = [await makeOrg(), await makeOrg()];
  const queued: unknown[][] = [];
  const count = await enqueueC6ReceiptSyncs({ add: (async (...args: unknown[]) => { queued.push(args); }) as never },
    new UnifiedCredentialService(getPostgresClient().pool));
  expect(count).toBe(queued.length);
  expect(queued.map(([name, data]) => [name, data])).toEqual(expect.arrayContaining([
    [C6_TENANT_JOB, { organizationId: a.org }], [C6_TENANT_JOB, { organizationId: b.org }]]));
});

it('E6: the rebuild for T deletes T\'s rows and cursor, resyncs, and leaves every column except projection_as_of identical and T2 untouched', async () => {
  const t = await makeOrg();
  const t2 = await makeOrg();
  append(t.org, ...[1, 2, 3, 4, 5, 6, 7].map(n => item(t.org, String(n), `2026-12-0${n}T10:00:00Z`)));
  append(t2.org, item(t2.org, '1', T1));
  await sync(t.org);
  await sync(t2.org);
  const ids = await held(t.org) as string[];
  expect(ids.length).toBeGreaterThan(6);
  const [rowsA, rowsB, cursorA, cursorB] = [await everyColumn(t.org), await everyColumn(t2.org), await cursor(t.org), await cursor(t2.org)];
  const dry = await runRebuild(['--organization', t.org]);
  expect([dry.code, dry.json]).toEqual([0, { mode: 'dry-run', organizationId: t.org, rows: ids.length, sha256: sha(ids) }]);
  expect(dry.out).toHaveLength(1);
  expect(await everyColumn(t.org)).toEqual(rowsA); // a dry run deletes nothing
  // A wrong --sha256 exits 2 and changes nothing.
  const wrong = await runRebuild(['--organization', t.org, '--apply', '--operator', 'ops-1', '--sha256', sha(ids.slice(1))]);
  expect([wrong.code, wrong.out]).toEqual([2, []]);
  expect([await everyColumn(t.org), await cursor(t.org)]).toEqual([rowsA, cursorA]);

  hive.asOf = '2026-12-12T00:00:00Z';
  hive.hits.length = 0;
  const applied = await runRebuild(['--organization', t.org, '--apply', '--operator', 'ops-1', '--sha256', sha(ids)]);
  expect(applied.code).toBe(0);
  expect(applied.json).toEqual({ mode: 'apply', operator: 'ops-1', organizationId: t.org, before: { rows: ids.length, sha256: sha(ids) },
    after: { rows: ids.length, sha256: sha(ids) }, identicalExceptProjectionAsOf: true, missing: 0, added: 0, changed: 0 });
  expect(hive.hits[0]).toEqual({ since: null, cursor: null }); // the cursor was deleted, so the resync starts from the beginning
  const rebuilt = await everyColumn(t.org);
  expect(rebuilt.map(({ projection_as_of, ...rest }) => rest)).toEqual(rowsA.map(({ projection_as_of, ...rest }) => rest));
  expect(rebuilt.every(r => r['projection_as_of'].toISOString() === '2026-12-12T00:00:00.000Z')).toBe(true); // it was resynced
  expect(await cursor(t.org)).toEqual({ ...cursorA, code: null });
  expect([await everyColumn(t2.org), await cursor(t2.org)]).toEqual([rowsB, cursorB]);
  // Nothing printed names the token, the key, the URL or the password.
  const printed = JSON.stringify([applied.out, applied.err, dry.err, wrong.err]);
  for (const secret of [t.token, t2.token, process.env['CREDENTIAL_ENCRYPTION_KEY']!, baseUrl, 'test-password-1']) expect(printed).not.toContain(secret);
  // C6 grew since: the difference is reported, not an error.
  append(t.org, item(t.org, 'z', '2026-12-11T10:00:00Z'));
  const grown = await runRebuild(['--organization', t.org, '--apply', '--operator', 'ops-1', '--sha256', sha(ids)]);
  expect(grown.json).toMatchObject({ before: { rows: ids.length }, after: { rows: ids.length + 1 }, identicalExceptProjectionAsOf: false, missing: 0, added: 1, changed: 0 });
});

it('E7: a rebuild whose resync fails rolls back on one connection: T\'s rows and cursor stay, exit 1, code c6_unavailable', async () => {
  const { org } = await makeOrg();
  append(org, ...[1, 2, 3, 4, 5].map(n => item(org, String(n), `2026-12-0${n}T10:00:00Z`)));
  await sync(org);
  const ids = await held(org) as string[];
  const [rowsA, cursorA] = [await everyColumn(org), await cursor(org)];
  expect(ids.length).toBeGreaterThan(hive.pageSize); // there is a second page to fail on
  hive.status = at => (at === null ? undefined : 500);
  statements.length = 0;
  const failed = await runRebuild(['--organization', org, '--apply', '--operator', 'ops-1', '--sha256', sha(ids)]);
  hive.status = undefined;
  expect([failed.code, failed.out]).toEqual([1, []]);
  expect(failed.err.join('\n')).toContain('c6_unavailable');
  expect([await everyColumn(org), await cursor(org)]).toEqual([rowsA, cursorA]);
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
