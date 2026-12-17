// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1354 (AAI S3a): the per-tenant C8 sync writes `cell` CIs through AISyncWriter with the organization's own hivecell-c8
 * principal, retires a held cell a successful read no longer serves (never deletes), and never stores `last_seen`, so a
 * heartbeat alone writes and audits nothing. Real journal, audit chain, credential store and ai_sync_cursors on PGlite as
 * the app login cmdb_user; Neo4j is an in-memory node map; C8 is a 127.0.0.1 server that checks the bearer token and answers
 * one Suite Contracts v2 C8 `GET /v1/cell` object (with `last_seen` and extra fields the sync must drop).
 */
import { fork } from 'child_process';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { join } from 'path';

const A = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const NO_CREDENTIAL = 'cccccccc-cccc-4ccc-cccc-cccccccccccc';
const TOKEN_A = `test-c8-token-${randomBytes(16).toString('hex')}`;
const TOKEN_B = `test-c8-token-${randomBytes(16).toString('hex')}`;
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
/** Every statement sent to PGlite, in order (the steady-state cost test counts the receipt reads in it). */
const statements: string[] = [];
function mockSql(text: string, params: unknown[] = [], op: 'query' | 'exec' = 'query') {
  const id = serial++;
  statements.push(text);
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
    async connect() { return { query: (text: string, params?: unknown[]) => mockSql(text, params), release: () => undefined }; }
    async end() { return undefined; }
  }
  return { ...actual, Pool, default: { ...actual, Pool } };
});
const mockGraph = { nodes: new Map<string, Record<string, any>>(), edges: [] as Array<{ from: string; to: string; type: string }>,
  fences: new Map<string, Record<string, unknown>>(), writes: [] as string[] };
jest.mock('neo4j-driver', () => {
  const actual = jest.requireActual('neo4j-driver');
  const record = (values: Record<string, unknown>) => ({ get: (key: string) => values[key], toObject: () => values });
  const owned = (id: unknown, org: unknown) => {
    const node = mockGraph.nodes.get(id as string);
    return node?.['organization_id'] === org ? node : undefined;
  };
  const run = async (query: string, params: Record<string, any> = {}) => {
    if (query.includes('SHOW CONSTRAINTS')) return { records: [record({ present: 1 })] };
    if (query.includes('MERGE (op:ReconciliationOp')) {
      return { records: [record(mockGraph.fences.get(params['op']) ?? { outcome: 'aborted', org: params['org'], ci: params['ci'], operation: params['operation'] })] };
    }
    if (query.includes('fences_created')) {
      mockGraph.writes.push(query);
      const relationship = /MERGE \(a\)-\[r:(\w+)\]->\(b\)/.exec(query);
      let applied = false;
      if (relationship) {
        applied = !!(owned(params['from'], params['org']) && owned(params['to'], params['org']));
        if (applied && !mockGraph.edges.some(e => e.from === params['from'] && e.to === params['to'] && e.type === relationship[1])) {
          mockGraph.edges.push({ from: params['from'], to: params['to'], type: relationship[1]! });
        }
      } else if (query.startsWith('CREATE (ci:CI')) {
        if (mockGraph.nodes.has(params['id'])) throw Object.assign(new Error('ci_id_unique'), { code: 'Neo.ClientError.Schema.ConstraintValidationFailed' });
        // Neo4j stores no null: `SET ci = $props` leaves a null property out and `SET ci += $props` removes it.
        mockGraph.nodes.set(params['id'], { ...Object.fromEntries(Object.entries(params['props']).filter(([, v]) => v !== null)),
          id: params['id'], organization_id: params['org'] });
        applied = true;
      } else {
        const node = owned(params['id'], params['org']);
        if (node && query.includes('DETACH DELETE')) mockGraph.nodes.delete(params['id']);
        else if (node) {
          for (const [key, value] of Object.entries(params['props'])) {
            if (value === null) delete node[key];
            else node[key] = value;
          }
        }
        applied = !!node;
      }
      for (const fence of applied ? params['fences'] : []) {
        mockGraph.fences.set(fence.op_id, { outcome: 'applied', org: params['org'], ci: fence.ci_id, operation: fence.operation });
      }
      return { records: [record({ fences_created: applied ? params['fences'].length : 0 })] };
    }
    if (query.includes('AS incarnationId')) { // Neo4jClient.getCIIncarnations
      return { records: (params['ids'] as string[]).map(id => owned(id, params['organizationId'])).filter(Boolean)
        .map(n => record({ ciId: n!['id'], incarnationId: n!['incarnation_id'] ?? null })) };
    }
    if (query.includes('UNWIND $frontier')) { // Neo4jClient.traverseCIs: one hop from every frontier CI
      // Production traversals follow DEPENDS_ON only (`[relationship:DEPENDS_ON]`), and the C4 sync writes USES, so these
      // routes never list a sync edge. GET /impact/graph is the one read that does (see the engine spy in the HAP-2030 tests).
      const outbound = query.includes('(source)-[relationship');
      const dependsOnly = query.includes('relationship:DEPENDS_ON');
      const hops: Array<Record<string, unknown>> = [];
      for (const sourceId of params['frontier'] as string[]) {
        const source = owned(sourceId, params['organizationId']);
        for (const edge of source ? mockGraph.edges : []) {
          if (dependsOnly && edge.type !== 'DEPENDS_ON') continue;
          const targetId = outbound ? (edge.from === sourceId ? edge.to : undefined) : (edge.to === sourceId ? edge.from : undefined);
          const target = targetId === undefined ? undefined : owned(targetId, params['organizationId']);
          if (target) hops.push({ source: { properties: source }, target: { properties: target }, relationship: { type: edge.type, properties: {} },
            startNodeId: edge.from, endNodeId: edge.to });
        }
      }
      return { records: hops.slice(0, actual.integer.toNumber(params['rowLimit'])).map(record) };
    }
    if (query.includes('AS key')) { // Neo4jClient.listOwnedKeys
      const keys = [...mockGraph.nodes.values()].filter(n => n['organization_id'] === params['organizationId']
        && n['type'] === params['type'] && typeof n[params['field']] === 'string' && n[params['field']] > params['after'])
        .map(n => n[params['field']] as string).sort().slice(0, actual.integer.toNumber(params['rowLimit']));
      return { records: keys.map(key => record({ key })) };
    }
    if (query.includes('AS present')) { // Neo4jClient.relationshipExists
      const hit = owned(params['from'], params['organizationId']) && owned(params['to'], params['organizationId'])
        && mockGraph.edges.some(e => e.from === params['from'] && e.to === params['to'] && query.includes(`[r:${e.type}]`));
      return { records: [record({ present: !!hit })] };
    }
    const node = owned(params['id'], params['organizationId']);
    if (query.includes('properties(ci) AS props')) return { records: node ? [record({ props: { ...node } })] : [] };
    if (query.trim().endsWith('RETURN ci')) return { records: node ? [record({ ci: { properties: node } })] : [] };
    mockGraph.writes.push(query);
    throw new Error(`unexpected statement: ${query}`);
  };
  const driver = () => ({ session: () => ({ run, close: async () => undefined }), close: async () => undefined });
  return { __esModule: true, ...actual, default: { ...actual.default, driver }, driver };
});
jest.mock('@cmdb/database/bullmq/queue-manager', () => ({}));
jest.mock('../../../auth/neo4j-auth.repository', () => ({
  Neo4jAuthRepository: jest.fn(() => ({ findUserById: async () => null, findApiKeyByKey: async () => null })),
}));
jest.mock('@cmdb/event-processor', () => ({
  ...jest.requireActual('@cmdb/event-processor'), getEventProducer: () => ({ emit: async () => [] }),
}));
// startAISyncC8 needs Redis: its queue and worker are recorders, the processor the worker was given is the real one.
const mockBull = { queues: [] as Array<{ name: string; added: unknown[][] }>,
  workers: [] as Array<{ name: string; processor: (job: unknown) => Promise<unknown>; closed: boolean }> };
jest.mock('bullmq', () => {
  class Queue {
    readonly state: { name: string; added: unknown[][] };
    constructor(name: string) { this.state = { name, added: [] }; mockBull.queues.push(this.state); }
    async add(...args: unknown[]) { this.state.added.push(args); return {}; }
    async close() { return undefined; }
  }
  class Worker {
    readonly state: { name: string; processor: (job: unknown) => Promise<unknown>; closed: boolean };
    constructor(name: string, processor: (job: unknown) => Promise<unknown>) {
      this.state = { name, processor, closed: false };
      mockBull.workers.push(this.state);
    }
    on() { return this; }
    async close() { this.state.closed = true; }
  }
  return { ...jest.requireActual('bullmq'), Queue, Worker };
});
jest.mock('@cmdb/database', () => ({
  ...jest.requireActual('@cmdb/database'),
  getRedisClient: () => ({ getConnection: () => ({ duplicate: () => ({ quit: async () => undefined }) }) }),
}));

import { CodedJobError, getEncryptionService, jobErrorCode, logger } from '@cmdb/common';
import { AISyncWriteRefused, AISyncWriter, getNeo4jClient, getPostgresClient, getUnifiedCredentialService } from '@cmdb/database';
import { c8Origin } from '../../../../../discovery-engine/src/ai-sync/c8-client';
import { C8_FANOUT_JOB, C8_TENANT_JOB, enqueueC8CellSyncs, syncC8Cells } from '../../../../../discovery-engine/src/ai-sync/c8-cell-sync';
import { C8_SYNC_CRON, startAISyncC8 } from '../../../../../discovery-engine/src/workers/ai-sync-c8.worker';
import { APP_GRANTS_SQL, ENTER_APP_LOGIN_SQL, assertAppLogin, createLoginRolesSql, journalReadAclSql, receiptTableSql } from './fixtures/app-login';

const rows = async (text: string, params: unknown[] = []) => (await mockSql(text, params)).rows;
const digest = (hex: string) => `sha256:${hex.repeat(64)}`;

/** A C8 `GET /v1/cell` body as Suite Contracts v2 C8, plus the fields the sync must never keep. */
const cellBody = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  cell_id: id, name: `cell ${id}`, endpoint: `https://cell-${id}.example:8443/`, parent_cell_id: null, enforcement_version: '1.4.0',
  sandbox_image_digest: digest('a'), cell_binary_version: '0.9.2', status: 'running', last_seen: '2026-12-17T10:00:00Z',
  lease_token: 'test-lease-token-secret', payload: { api_key: 'fake-sk-0000' }, ...over });

type Mode = 'ok' | '404' | '503' | 'reset' | '401' | 'html';
const c8 = { mode: 'ok' as Mode, bodies: new Map<string, Record<string, unknown>>(), hits: [] as Array<{ url: string; auth: string }> };
const server: Server = createServer((req, res) => {
  const auth = String(req.headers.authorization);
  c8.hits.push({ url: req.url!, auth });
  const send = (code: number, body: string, type = 'application/json') => {
    res.writeHead(code, { 'content-type': type });
    res.end(body);
  };
  if (c8.mode === 'reset') return req.socket.destroy();
  if (c8.mode === '404') return send(404, '{"error":"not_found"}');
  if (c8.mode === '503') return send(503, '{"error":"unavailable"}');
  if (c8.mode === '401') return send(401, '{"error":"unauthenticated"}');
  if (c8.mode === 'html') return send(200, '<html>not json</html>', 'text/html');
  const body = req.url === '/v1/cell' && auth.startsWith('Bearer ') ? c8.bodies.get(auth.slice(7)) : undefined;
  return body ? send(200, JSON.stringify(body)) : send(401, '{"error":"unauthenticated"}');
});
let baseUrl = '';
const sync = (org: string) => syncC8Cells(org, { neo4j: getNeo4jClient(), pool: getPostgresClient().pool, baseUrl });
const ciOf = (org: string, cellId: string) => [...mockGraph.nodes.values()]
  .find(n => n['organization_id'] === org && n['type'] === 'cell' && n['cell_id'] === cellId);
const cursor = async (org: string) => (await rows(`SELECT cursor, as_of, last_error_code FROM ai_sync_cursors
  WHERE organization_id = $1 AND stream = 'c8_cells'`, [org]))[0];
const auditRows = () => rows(`SELECT entity_id, action, actor, actor_type, organization_id FROM audit_log ORDER BY timestamp, id`);
/** What an unchanged run must leave as it was: every node, the journal and the audit chain. */
const snapshot = async () => ({ nodes: JSON.stringify([...mockGraph.nodes.entries()]), graphWrites: mockGraph.writes.length,
  ...(await rows(`SELECT (SELECT count(*)::int FROM ci_reconciliation_operations) AS ops,
    (SELECT count(*)::int FROM audit_log) AS audit`))[0] });
/** The stored as-of stamp moves on a changed read only, so two runs must differ in time for the check to mean anything. */
const later = () => new Promise<void>(resolve => setTimeout(resolve, 5));

beforeAll(async () => {
  const migrations = join(__dirname, '../../../../../database/src/postgres/migrations');
  const sql = (file: string) => readFileSync(join(migrations, file), 'utf8');
  const schema = sql('001_complete_schema.sql');
  await mockSql(['CREATE SCHEMA cmdb;', ...schema.match(/CREATE TYPE audit_\w+ AS ENUM \([^;]*\);/g)!, ...['audit_log', 'cmdb.dim_ci',
    'ci_source_lineage', 'ci_field_sources', 'reconciliation_conflicts', 'reconciliation_rules', 'source_authority', 'ci_change_history',
    'dim_business_services', 'credentials'].map(table => schema.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table.replace('.', '\\.')} \\([\\s\\S]*?\\n\\);`))![0])]
    .join('\n'), [], 'exec');
  for (const file of ['003_audit_hash_chain.sql', '011_ci_organization_scope.sql', '028_change_history_reconciliation_org_provenance.sql',
    '029_reconciliation_conflict_identity_rules.sql', '037_reconciliation_org_contract.sql']) await mockSql(sql(file), [], 'exec');
  await mockSql(`ALTER TABLE credentials ADD COLUMN organization_id UUID;
    ALTER TABLE ci_change_history ADD COLUMN ci_incarnation_id UUID;
    ALTER TABLE ci_change_history ADD CONSTRAINT ci_change_history_organization_required CHECK (organization_id IS NOT NULL) NOT VALID;`,
  [], 'exec'); // 021, 025
  const [{ db }] = (await mockSql('SELECT current_database() AS db')).rows;
  await mockSql(`${createLoginRolesSql(db)} RESET ROLE; ${APP_GRANTS_SQL} ${journalReadAclSql()}
    GRANT SELECT, INSERT, UPDATE ON ci_reconciliation_operations, ci_reconciliation_epochs, ci_field_sources, ci_source_lineage,
      reconciliation_conflicts, source_authority TO cmdb_user;
    GRANT SELECT ON reconciliation_rules TO cmdb_user; GRANT SELECT, INSERT ON ci_change_history TO cmdb_user;
    GRANT SELECT ON credentials TO cmdb_user;
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA public, cmdb TO cmdb_user;`, [], 'exec');
  await mockSql(`BEGIN;\n${sql('047_ai_sync_cursors.sql')}\nCOMMIT;`, [], 'exec');
  await mockSql(receiptTableSql(), [], 'exec');
  // Given each of A and B its own hivecell-c8 principal in the credential store (encrypted like every stored credential).
  for (const [org, token] of [[A, TOKEN_A], [B, TOKEN_B]] as const) {
    await mockSql(`INSERT INTO credentials (name, protocol, scope, credentials, tags, created_by, organization_id)
      VALUES ($3, 'bearer', 'api', $1::jsonb, ARRAY['hivecell-c8'], 'admin', $2)`,
    [JSON.stringify(getEncryptionService().encrypt(JSON.stringify({ token }))), org, `hivecell c8 ${org}`]);
  }
  await mockSql(ENTER_APP_LOGIN_SQL, [], 'exec');
  await assertAppLogin(async text => (await mockSql(text)).rows);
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

const CELL_C = 'cell-c';
const CELL_D = 'cell-d';

it('AC1: the first sync creates one cell CI with the stored attributes, source hivecell-c8, lifecycle live, one system-actor audit row and no last_seen', async () => {
  c8.bodies.set(TOKEN_A, cellBody(CELL_C, { parent_cell_id: null, enforcement_version: 7 }));
  const result = await sync(A);
  expect(result).toEqual({ success: true, created: 1, updated: 0, unchanged: 0, retired: 0 });
  const ci = ciOf(A, CELL_C)!;
  expect(ci).toMatchObject({ name: `cell ${CELL_C}`, cell_id: CELL_C, endpoint: `https://cell-${CELL_C}.example:8443/`,
    enforcement_version: 7, sandbox_image_digest: digest('a'), cell_binary_version: '0.9.2', cell_status: 'running',
    authoritative_source: 'hivecell-c8', lifecycle: 'live' });
  expect(typeof ci['c8_as_of']).toBe('string');
  expect(ci).not.toHaveProperty('last_seen');
  expect(await auditRows()).toEqual([{ entity_id: ci['id'], action: 'CREATE', actor: 'sync:c8_cells', actor_type: 'system', organization_id: A }]);
  expect(await cursor(A)).toEqual({ cursor: ci['c8_as_of'], as_of: new Date(ci['c8_as_of']), last_error_code: null });
  expect([...mockGraph.nodes.values()].filter(n => n['type'] === 'cell')).toHaveLength(1);
});

it('AC2: a repeat run, and a run whose only difference is a later last_seen, are unchanged: no journal operation, no audit row, the stored c8_as_of as it was', async () => {
  const before = await snapshot();
  await later();
  await expect(sync(A)).resolves.toEqual({ success: true, created: 0, updated: 0, unchanged: 1, retired: 0 });
  expect(await snapshot()).toEqual(before);
  await later();
  c8.bodies.set(TOKEN_A, cellBody(CELL_C, { enforcement_version: 7, last_seen: '2026-12-17T10:15:00Z', lease_token: 'test-lease-token-rotated' }));
  await expect(sync(A)).resolves.toEqual({ success: true, created: 0, updated: 0, unchanged: 1, retired: 0 });
  expect(await snapshot()).toEqual(before);
});

it('AC3: a status change from running to draining is one updated write with exactly one new audit row', async () => {
  const before = await snapshot();
  const stamp = ciOf(A, CELL_C)!['c8_as_of'];
  await later();
  c8.bodies.set(TOKEN_A, cellBody(CELL_C, { enforcement_version: 7, status: 'draining' }));
  await expect(sync(A)).resolves.toEqual({ success: true, created: 0, updated: 1, unchanged: 0, retired: 0 });
  const ci = ciOf(A, CELL_C)!;
  expect(ci).toMatchObject({ cell_status: 'draining', lifecycle: 'live' });
  expect(ci['c8_as_of']).not.toBe(stamp);
  expect((await snapshot()).audit).toBe(before.audit + 1);
  expect((await auditRows()).at(-1)).toEqual({ entity_id: ci['id'], action: 'UPDATE', actor: 'sync:c8_cells', actor_type: 'system', organization_id: A });
});

it('AC4: a held live cell a successful read no longer serves is retired (kept, one audit row, none on repeat) and is live again when served; nothing is deleted', async () => {
  const before = await snapshot();
  c8.bodies.set(TOKEN_A, cellBody(CELL_D));
  await expect(sync(A)).resolves.toEqual({ success: true, created: 1, updated: 0, unchanged: 0, retired: 1 });
  const c = ciOf(A, CELL_C)!;
  expect(c).toMatchObject({ lifecycle: 'retired', cell_status: 'draining', authoritative_source: 'hivecell-c8' });
  expect(ciOf(A, CELL_D)).toMatchObject({ lifecycle: 'live', cell_status: 'running' });
  expect((await snapshot()).audit).toBe(before.audit + 2); // D created, C retired
  const settled = await snapshot();
  await later();
  await expect(sync(A)).resolves.toEqual({ success: true, created: 0, updated: 0, unchanged: 1, retired: 0 });
  expect(await snapshot()).toEqual(settled);
  // C is served again (D no longer is): C is live, D retires.
  c8.bodies.set(TOKEN_A, cellBody(CELL_C, { enforcement_version: 7, status: 'draining' }));
  await expect(sync(A)).resolves.toEqual({ success: true, created: 0, updated: 1, unchanged: 0, retired: 1 });
  expect([ciOf(A, CELL_C)!['lifecycle'], ciOf(A, CELL_D)!['lifecycle']]).toEqual(['live', 'retired']);
  expect(mockGraph.writes.filter(q => q.includes('DELETE'))).toEqual([]);
  expect([...mockGraph.nodes.values()].filter(n => n['organization_id'] === A && n['type'] === 'cell')).toHaveLength(2);
});

it.each([
  ['404', { mode: '404' as Mode }, 'c8_not_found'],
  ['503', { mode: '503' as Mode }, 'c8_unavailable'],
  ['a transport failure', { mode: 'reset' as Mode }, 'c8_unavailable'],
  ['401', { mode: '401' as Mode }, 'c8_unauthenticated'],
  ['a non-JSON body', { mode: 'html' as Mode }, 'c8_invalid_response'],
  ['an endpoint with userinfo', { mode: 'ok' as Mode, body: cellBody(CELL_C, { endpoint: 'https://user:fake-pw-0000@cell-c.example/' }) }, 'c8_invalid_response'],
  ['a status outside running, suspended and draining', { mode: 'ok' as Mode, body: cellBody(CELL_C, { status: 'unknown' }) }, 'c8_invalid_response'],
])('AC5: %s changes, retires and deletes nothing, keeps the cursor, records the fixed c8_* code and exposes no token', async (_label, failure, code) => {
  const logs = (['info', 'warn', 'error', 'debug'] as const).map(level => jest.spyOn(logger, level));
  const good = c8.bodies.get(TOKEN_A);
  c8.mode = failure.mode;
  if ('body' in failure) c8.bodies.set(TOKEN_A, failure.body);
  try {
    const [nodes, stored] = [await snapshot(), await cursor(A)];
    const result = await sync(A);
    expect(result).toEqual({ success: false, created: 0, updated: 0, unchanged: 0, retired: 0 });
    expect(await snapshot()).toEqual(nodes);
    expect(await cursor(A)).toEqual({ ...stored, last_error_code: code });
    expect(JSON.stringify([result, logs.map(spy => spy.mock.calls)])).not.toContain(TOKEN_A);
    expect(JSON.stringify(logs.map(spy => spy.mock.calls))).not.toContain('fake-pw-0000');
  } finally {
    c8.mode = 'ok';
    if (good) c8.bodies.set(TOKEN_A, good);
    logs.forEach(spy => spy.mockRestore());
  }
});

it('AC6: an organization without a hivecell-c8 credential makes no C8 request; each organization reads with its own token and writes only its own CIs', async () => {
  const before = { ...(await snapshot()), hits: c8.hits.length };
  await expect(sync(NO_CREDENTIAL)).resolves.toEqual({ success: false, created: 0, updated: 0, unchanged: 0, retired: 0 });
  expect({ ...(await snapshot()), hits: c8.hits.length }).toEqual(before);
  expect(await cursor(NO_CREDENTIAL)).toEqual({ cursor: null, as_of: null, last_error_code: 'c8_no_credential' });
  expect([...mockGraph.nodes.values()].filter(n => n['organization_id'] === NO_CREDENTIAL)).toEqual([]);
  // B serves a cell with the same cell_id as A's: two CIs, one per organization.
  const heldA = { ...ciOf(A, CELL_C)! };
  c8.bodies.set(TOKEN_B, cellBody(CELL_C, { name: 'cell of B' }));
  c8.hits.length = 0;
  await expect(sync(B)).resolves.toEqual({ success: true, created: 1, updated: 0, unchanged: 0, retired: 0 });
  await expect(sync(A)).resolves.toMatchObject({ success: true, created: 0, retired: 0 });
  expect(c8.hits.map(hit => hit.auth)).toEqual([`Bearer ${TOKEN_B}`, `Bearer ${TOKEN_A}`]);
  const b = ciOf(B, CELL_C)!;
  expect(b).toMatchObject({ name: 'cell of B', organization_id: B, lifecycle: 'live' });
  expect(b['id']).not.toBe(heldA['id']);
  expect(ciOf(A, CELL_C)).toMatchObject({ name: heldA['name'], organization_id: A, lifecycle: 'live' });
  expect([...mockGraph.nodes.values()].filter(n => n['organization_id'] === B).map(n => n['id'])).toEqual([b['id']]);
});

it('AC7: only the brief section 4 cell fields are stored; last_seen, lease_token and unknown fields never reach the graph or the audit rows', async () => {
  c8.bodies.set(TOKEN_B, cellBody('cell-full', { parent_cell_id: 'cell-root', enforcement_version: '2.0.1', status: 'suspended',
    last_seen: '2026-12-17T11:00:00Z', lease_token: 'test-lease-token-secret', api_token: TOKEN_B, unexpected: { nested: 'SECRET-PAYLOAD' } }));
  await expect(sync(B)).resolves.toMatchObject({ success: true, created: 1 });
  const ci = ciOf(B, 'cell-full')!;
  const WRITER = ['id', 'organization_id', 'type', 'name', 'status', 'environment', 'discovered_at', 'metadata', 'incarnation_id',
    'authoritative_source', 'lifecycle'];
  expect(Object.keys(ci).sort()).toEqual([...WRITER, 'cell_id', 'endpoint', 'parent_cell_id', 'enforcement_version',
    'sandbox_image_digest', 'cell_binary_version', 'cell_status', 'c8_as_of'].sort());
  expect(ci).toMatchObject({ parent_cell_id: 'cell-root', enforcement_version: '2.0.1', cell_status: 'suspended' });
  const audit = await rows(`SELECT changes, metadata FROM audit_log WHERE entity_id = $1`, [ci['id']]);
  const stored = JSON.stringify([[...mockGraph.nodes.values()], audit]);
  expect(audit).toHaveLength(1);
  expect(stored).not.toMatch(new RegExp(`last_seen|lease|SECRET|fake-sk-0000|unexpected|${TOKEN_B}|2026-12-17T11:00:00Z`));
});

it('AC9: the fan-out job data is {} and each tenant job is {organizationId}; the sync starts only for an http(s) HIVECELL_C8_URL without userinfo', async () => {
  expect([undefined, '', 'not a url', 'ftp://c8.internal', 'https://u:p@c8.internal', 'https://tok@c8.internal', 'https://c8.internal:8443/v1/cell?x=1']
    .map(c8Origin)).toEqual([null, null, null, null, null, null, 'https://c8.internal:8443']);
  for (const url of [undefined, '', 'ftp://c8.internal', 'https://u:p@c8.internal']) await expect(startAISyncC8(url)).resolves.toBeNull();
  expect(mockBull.queues).toEqual([]);
  const handle = (await startAISyncC8(baseUrl))!;
  expect(handle).not.toBeNull();
  const [queue] = mockBull.queues;
  const [worker] = mockBull.workers;
  expect([queue!.name, worker!.name]).toEqual(['ai-sync-c8-cells', 'ai-sync-c8-cells']);
  expect(queue!.added).toEqual([[C8_FANOUT_JOB, {}, expect.objectContaining({ repeat: { pattern: C8_SYNC_CRON }, jobId: 'c8-cells-fanout-repeatable' })]]);
  expect(C8_SYNC_CRON).toBe('*/15 * * * *');
  // The processor the worker was given: the fan-out enqueues one tenant job per organization holding a principal.
  queue!.added.length = 0;
  await expect(worker!.processor({ name: C8_FANOUT_JOB, data: {} })).resolves.toEqual({ enqueued: 2 });
  expect(queue!.added.map(([name, data]) => [name, data])).toEqual([[C8_TENANT_JOB, { organizationId: A }], [C8_TENANT_JOB, { organizationId: B }]]);
  expect(JSON.stringify(queue!.added)).not.toMatch(new RegExp(`${TOKEN_A}|${TOKEN_B}`));
  // A tenant job syncs; job data with anything but the organization id (a token, say) is refused.
  c8.bodies.set(TOKEN_A, cellBody(CELL_C, { enforcement_version: 7, status: 'draining' }));
  await expect(worker!.processor({ name: C8_TENANT_JOB, data: { organizationId: A } }))
    .resolves.toMatchObject({ success: true, created: 0, retired: 0 });
  for (const data of [{ organizationId: A, token: TOKEN_A }, { organizationId: 'not-a-uuid' }, {}]) {
    const refused = await worker!.processor({ name: C8_TENANT_JOB, data }).catch((error: unknown) => error);
    expect([refused instanceof CodedJobError, jobErrorCode(refused)]).toEqual([true, 'ERR_VALIDATION']);
  }
  await expect(enqueueC8CellSyncs({ add: (async () => undefined) as never }, getUnifiedCredentialService(getPostgresClient().pool))).resolves.toBe(2);
  await handle.close();
  expect(worker!.closed).toBe(true);
});

it('AC10: retire refuses a class its stream does not write, never creates (missing) and never repeats (unchanged)', async () => {
  const writer = new AISyncWriter(getNeo4jClient());
  const before = await snapshot();
  await expect(writer.retire(A, 'c4_releases', 'cell', CELL_C, new Date().toISOString())).rejects.toBeInstanceOf(AISyncWriteRefused);
  await expect(writer.retire(A, 'c8_cells', 'agent-release', digest('1'), new Date().toISOString())).rejects.toBeInstanceOf(AISyncWriteRefused);
  expect(await snapshot()).toEqual(before);
  await expect(writer.retire(A, 'c8_cells', 'cell', 'cell-never-seen', new Date().toISOString())).resolves.toBe('missing');
  expect(await snapshot()).toEqual(before);
  const fresh = { class: 'cell' as const, name: 'cell w', lifecycle: 'live' as const, attributes: { cell_id: 'cell-w', cell_status: 'running' } };
  await expect(writer.upsert(A, 'c8_cells', fresh)).resolves.toMatchObject({ action: 'created' });
  const created = await snapshot();
  const stamp = '2026-12-17T12:00:00.000Z';
  await expect(writer.retire(A, 'c8_cells', 'cell', 'cell-w', stamp)).resolves.toBe('retired');
  expect(ciOf(A, 'cell-w')).toMatchObject({ lifecycle: 'retired', c8_as_of: stamp });
  const retired = await snapshot();
  expect(retired.audit).toBe(created.audit + 1);
  await expect(writer.retire(A, 'c8_cells', 'cell', 'cell-w', '2026-12-17T13:00:00.000Z')).resolves.toBe('unchanged');
  expect(await snapshot()).toEqual(retired);
  expect(mockGraph.writes.filter(q => q.includes('DELETE'))).toEqual([]);
});
