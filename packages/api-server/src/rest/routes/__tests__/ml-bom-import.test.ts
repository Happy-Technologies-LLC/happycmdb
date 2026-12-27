// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3637: POST /api/v1/ai/ml-bom through the real RestAPIServer (mounts, authentication, error handling), router,
 * controller, AISyncWriter, journal and AuditService on PGlite as the non-owner app login; Neo4j is an in-memory node
 * map that records every graph write. `intrude` lets another source act between two of the writer's statements.
 */
import { fork } from 'child_process';
import { randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Ajv } from 'ajv';
import request from 'supertest';

// Placeholder config so loadConfig() validates; no Neo4j, Redis or PostgreSQL server is contacted. AUDIT_CHAIN_KEY is
// set only after the first test: the chain kernel is memoized once built.
Object.assign(process.env, {
  JWT_SECRET: randomBytes(32).toString('hex'), CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  NEO4J_URI: 'bolt://127.0.0.1:1', NEO4J_USERNAME: 'unused', NEO4J_PASSWORD: 'unused',
  POSTGRES_HOST: '127.0.0.1', POSTGRES_DB: 'unused', POSTGRES_USER: 'unused', POSTGRES_PASSWORD: 'unused',
  REDIS_HOST: '127.0.0.1', KAFKA_CLIENT_ID: 'unused', KAFKA_GROUP_ID: 'unused',
});
delete process.env['AUDIT_CHAIN_KEY'];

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
function mockSql(text: string, params: unknown[] = [], op: 'query' | 'exec' = 'query') {
  const id = serial++;
  const call = Promise.withResolvers<{ rows: Record<string, any>[]; rowCount: number }>();
  pending.set(id, call);
  host.send({ id, op, sql: text, params });
  return call.promise;
}
jest.mock('pg', () => {
  const actual = jest.requireActual('pg');
  const sqlOf = (query: string | { text: string; values?: unknown[] }, params?: unknown[]) =>
    typeof query === 'string' ? mockSql(query, params) : mockSql(query.text, query.values);
  class Pool {
    options = {};
    on() { return this; }
    query(query: string | { text: string; values?: unknown[] }, params?: unknown[]) { return sqlOf(query, params); }
    async connect() { return { query: sqlOf, release: () => undefined }; }
    async end() { return undefined; }
  }
  return { ...actual, Pool, default: { ...actual, Pool } };
});

const mockGraph = {
  nodes: new Map<string, Record<string, unknown>>(), fences: new Map<string, Record<string, unknown>>(), writes: [] as string[],
  intrude: undefined as ((query: string, params: Record<string, any>) => void) | undefined,
};
jest.mock('neo4j-driver', () => {
  const actual = jest.requireActual('neo4j-driver');
  const record = (values: Record<string, unknown>) => ({ get: (key: string) => values[key], toObject: () => values });
  const owned = (id: unknown, org: unknown) => {
    const node = mockGraph.nodes.get(id as string);
    return node?.['organization_id'] === org ? node : undefined;
  };
  /** Neo4j stores no null. */
  const assign = (node: Record<string, unknown>, props: Record<string, unknown>) => {
    for (const [field, value] of Object.entries(props)) {
      if (value === null) delete node[field]; else node[field] = value;
    }
    return node;
  };
  const run = async (query: string, params: Record<string, any> = {}) => {
    mockGraph.intrude?.(query, params);
    if (query.includes('SHOW CONSTRAINTS')) return { records: [record({ present: 1 })] };
    if (query.includes('MERGE (op:ReconciliationOp')) {
      return { records: [record(mockGraph.fences.get(params['op']) ?? { outcome: 'aborted', org: params['org'], ci: params['ci'], operation: params['operation'] })] };
    }
    if (query.includes('fences_created')) {
      mockGraph.writes.push(query);
      let node = owned(params['id'], params['org']);
      if (query.startsWith('CREATE (ci:CI')) {
        if (mockGraph.nodes.has(params['id'])) throw Object.assign(new Error('ci_id_unique'), { code: 'Neo.ClientError.Schema.ConstraintValidationFailed' });
        node = assign({ id: params['id'], organization_id: params['org'] }, params['props']);
        mockGraph.nodes.set(params['id'], node);
      } else if (node) assign(node, params['props']);
      for (const fence of node ? params['fences'] : []) {
        mockGraph.fences.set(fence.op_id, { outcome: 'applied', org: params['org'], ci: fence.ci_id, operation: fence.operation });
      }
      return { records: [record({ fences_created: node ? params['fences'].length : 0 })] };
    }
    if (query.includes('ci.type IN $types')) { // the export's list
      const found = [...mockGraph.nodes.values()]
        .filter(node => node['organization_id'] === params['organizationId'] && params['types'].includes(node['type']))
        .sort((a, b) => (`${a['type']} ${a['id']}` < `${b['type']} ${b['id']}` ? -1 : 1));
      return { records: found.map(node => record({ ci: { properties: { ...node } } })) };
    }
    const node = owned(params['id'], params['organizationId']);
    if (query.includes('properties(ci) AS props')) return { records: node ? [record({ props: { ...node } })] : [] };
    if (query.trim().endsWith('RETURN ci')) return { records: node ? [record({ ci: { properties: node } })] : [] };
    mockGraph.writes.push(query); // an unrecognised statement counts as a graph write
    throw new Error(`unexpected statement: ${query}`);
  };
  const driver = () => ({ session: () => ({ run, close: async () => undefined }), close: async () => undefined });
  return { __esModule: true, ...actual, default: { ...actual.default, driver }, driver };
});
// The real @cmdb/database, the job routes and the rate limiter would open Redis connections; nothing here uses one.
jest.mock('ioredis', () => {
  class Redis { on() { return this; } }
  return { __esModule: true, default: Redis, Redis };
});
jest.mock('@cmdb/database/bullmq/queue-manager', () => ({}));
jest.mock('@cmdb/event-processor', () => ({
  ...jest.requireActual('@cmdb/event-processor'), getEventProducer: () => ({ emit: async () => [] }),
}));
jest.mock('../jobs.routes', () => ({ __esModule: true, default: jest.requireActual('express').Router() }));
jest.mock('../../../middleware/rate-limit.middleware', () => {
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  return { RateLimitMiddleware: function RateLimitMiddleware() { return new Proxy({}, { get: () => () => pass }); } };
});
// bcrypt's native binding is only used for password login, which token verification never calls.
jest.mock('bcrypt', () => ({}));
type Role = 'operator' | 'viewer';
interface User { _id: string; _username: string; _role: Role; _enabled: boolean; _organizationId?: string }
const mockUsers = new Map<string, User>();
jest.mock('../../../auth/neo4j-auth.repository', () => ({
  Neo4jAuthRepository: jest.fn(() => ({
    findUserById: async (id: string) => mockUsers.get(id) ?? null,
    findApiKeyByKey: async () => null,
    updateApiKeyLastUsed: async () => undefined,
  })),
}));

// Imported after mocks are registered (jest hoists jest.mock).
import { loadConfig, logger } from '@cmdb/common';
import { AISyncWriter, getNeo4jClient } from '@cmdb/database';
import { JWTService } from '../../../auth/jwt.service';
import { compileBomSchema } from '../../../services/ml-bom-schema';
import { RestAPIServer } from '../../server';
import { APP_GRANTS_SQL, ENTER_APP_LOGIN_SQL, assertAppLogin, createLoginRolesSql, journalReadAclSql } from './fixtures/app-login';

const server = new RestAPIServer();
server.setupErrorHandling();
const app = server.getApp();
const jwt = new JWTService(loadConfig().auth.jwt);

const MEDIA = 'application/vnd.cyclonedx+json';
const PATH = '/api/v1/ai/ml-bom';

/** A signed-in user; without an organization unless one is given. */
function user(organizationId?: string, role: Role = 'operator') {
  const id = `user-${randomUUID()}`;
  mockUsers.set(id, { _id: id, _username: id, _role: role, _enabled: true, ...(organizationId && { _organizationId: organizationId }) });
  return { Authorization: `Bearer ${jwt.generateAccessToken(id, id, role, organizationId, 0, Math.floor(Date.now() / 1000))}` };
}
/** A new organization and its operator, so no test sees another's CIs. */
function tenant() {
  const org = randomUUID();
  const as = user(org);
  return { org, as, userId: [...mockUsers.keys()].at(-1)! };
}
const post = (as: Record<string, string>, body: unknown, type = MEDIA) =>
  request(app).post(PATH).set(as).set('Content-Type', type).send(typeof body === 'string' ? body : JSON.stringify(body));

const rows = async (text: string, params: unknown[] = []) => (await mockSql(text, params)).rows;
const ciNodes = (org: string) => [...mockGraph.nodes.values()].filter(node => node['organization_id'] === org);
const ciNode = (org: string, field: string, value: string) => ciNodes(org).find(node => node[field] === value);
/** Everything a refused import must leave as it was. */
const snapshot = async () => ({
  nodes: JSON.stringify([...mockGraph.nodes]), graphWrites: mockGraph.writes.length,
  ...(await rows(`SELECT (SELECT count(*)::int FROM ci_reconciliation_operations) AS ops,
    (SELECT count(*)::int FROM audit_log) AS audit`))[0],
});
const journalStates = async (ciId: string) =>
  (await rows('SELECT state FROM ci_reconciliation_operations WHERE ci_id = $1 ORDER BY created_at', [ciId])).map(r => r['state']);

const DIGEST = 'ab'.repeat(32);
const property = (field: string, value: string) => ({ name: `happycmdb:${field}`, value });
const model = (overrides: Record<string, unknown> = {}) => ({
  type: 'machine-learning-model', name: 'org/model-large', version: '2.1.0', hashes: [{ alg: 'SHA-256', content: DIGEST }],
  properties: [property('profile', 'chat'), property('framework', 'pytorch'), property('inference_runtime', 'vllm'),
    property('lifecycle', 'live')],
  ...overrides,
});
const dataset = (overrides: Record<string, unknown> = {}) => ({
  type: 'data', name: 'Support corpus', version: '2026-01',
  properties: [property('dataset_id', 'corpus-1'), property('lifecycle', 'retired')],
  ...overrides,
});
/** A second, valid model: what a refused file must not create either. */
const other = () => model({ name: 'org/other-model' });
const bom = (components: unknown[], extra: Record<string, unknown> = {}) =>
  ({ bomFormat: 'CycloneDX', specVersion: '1.7', metadata: { timestamp: '2026-11-06T12:00:00Z' }, components, ...extra });

const writer = () => new AISyncWriter(getNeo4jClient());
const MODEL_WRITE = { class: 'ai-model' as const, name: 'org/model-large (chat)', attributes: { model_id: 'org/model-large', profile: 'chat' } };
/** The CI id the import gives `model()` in `org`. */
const modelId = async (org: string) => (await writer().inspect(org, 'ml_bom', MODEL_WRITE)).ciId;
/** `model()`'s CI as another writer left it: `source` omitted, the CI states none. */
const held = (org: string, id: string, source?: string) => ({ id, organization_id: org, type: 'ai-model', name: 'theirs',
  model_id: 'org/model-large', profile: 'chat', framework: 'their-framework', incarnation_id: randomUUID(),
  ...(source && { authoritative_source: source }) });
const isPropertiesRead = (id: string) => (query: string, params: Record<string, any>) =>
  query.includes('properties(ci) AS props') && params['id'] === id;
const isCreate = (id: string) => (query: string, params: Record<string, any>) => query.startsWith('CREATE (ci:CI') && params['id'] === id;
/** Runs `act` once, before the graph answers the `nth` statement `when` matches. */
function intrude(when: (query: string, params: Record<string, any>) => boolean, act: () => void, nth = 1) {
  let seen = 0;
  mockGraph.intrude = (query, params) => {
    if (when(query, params) && ++seen === nth) act();
  };
}

beforeAll(async () => {
  const migrations = join(__dirname, '../../../../../database/src/postgres/migrations');
  const sql = (file: string) => readFileSync(join(migrations, file), 'utf8');
  const schema = sql('001_complete_schema.sql');
  await mockSql(['CREATE SCHEMA cmdb;', ...schema.match(/CREATE TYPE audit_\w+ AS ENUM \([^;]*\);/g)!, ...['audit_log', 'cmdb.dim_ci',
    'ci_source_lineage', 'ci_field_sources', 'reconciliation_conflicts', 'reconciliation_rules', 'source_authority', 'ci_change_history',
    'dim_business_services'].map(table => schema.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table.replace('.', '\\.')} \\([\\s\\S]*?\\n\\);`))![0])]
    .join('\n'), [], 'exec');
  for (const file of ['003_audit_hash_chain.sql', '011_ci_organization_scope.sql', '028_change_history_reconciliation_org_provenance.sql',
    '029_reconciliation_conflict_identity_rules.sql', '037_reconciliation_org_contract.sql']) await mockSql(sql(file), [], 'exec');
  // The journal's schema gate (025, 036) also requires this column and constraint.
  await mockSql(`ALTER TABLE ci_change_history ADD COLUMN ci_incarnation_id UUID;
    ALTER TABLE ci_change_history ADD CONSTRAINT ci_change_history_organization_required CHECK (organization_id IS NOT NULL) NOT VALID;`,
  [], 'exec');
  const [{ db }] = (await mockSql('SELECT current_database() AS db')).rows;
  await mockSql(`${createLoginRolesSql(db)} RESET ROLE; ${APP_GRANTS_SQL} ${journalReadAclSql()}
    GRANT SELECT, INSERT, UPDATE ON ci_reconciliation_operations, ci_reconciliation_epochs TO cmdb_user;
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA public, cmdb TO cmdb_user; ${ENTER_APP_LOGIN_SQL}`, [], 'exec');
  await assertAppLogin(async text => (await mockSql(text)).rows);
}, 60000);
beforeEach(() => { mockGraph.intrude = undefined; });
afterAll(() => { host.kill(); });

it('answers 503 and writes nothing while the audit chain is not ready, before reporting a source conflict', async () => {
  const { org, as } = tenant();
  const id = await modelId(org);
  mockGraph.nodes.set(id, held(org, id, 'happylab-c4'));
  for (const components of [[dataset()], [dataset(), model()]]) {
    const before = await snapshot();
    const res = await post(as, bom(components));
    expect([res.status, res.body.message]).toEqual([503, 'CI write temporarily unavailable']);
    expect(await snapshot()).toEqual(before);
  }
});

describe('with the audit chain ready', () => {
  beforeAll(() => { process.env['AUDIT_CHAIN_KEY'] = randomBytes(32).toString('hex'); });

  describe('import, export, re-import', () => {
    it('round-trips a sample model and dataset: import creates them, export returns every posted value, re-importing the export writes nothing', async () => {
      const { org, as } = tenant();
      const res = await post(as, bom([model({ 'bom-ref': 'ref-model' }), dataset({ 'bom-ref': 'ref-dataset' })]));

      expect(res.status).toBe(200);
      const stored = { model: ciNode(org, 'model_id', 'org/model-large')!, dataset: ciNode(org, 'dataset_id', 'corpus-1')! };
      expect(res.body).toEqual({ success: true, components: [
        { index: 0, ci_id: stored.model['id'], action: 'created' }, { index: 1, ci_id: stored.dataset['id'], action: 'created' }] });
      expect(stored.model).toMatchObject({ type: 'ai-model', name: 'org/model-large (chat)', profile: 'chat', model_version: '2.1.0',
        weights_hash: `sha256:${DIGEST}`, framework: 'pytorch', inference_runtime: 'vllm', lifecycle: 'live',
        ml_bom_as_of: '2026-11-06T12:00:00Z', authoritative_source: 'cyclonedx-ml-bom' });
      expect(stored.dataset).toMatchObject({ type: 'ai-dataset', name: 'Support corpus', dataset_version: '2026-01',
        lifecycle: 'retired', ml_bom_as_of: '2026-11-06T12:00:00Z', authoritative_source: 'cyclonedx-ml-bom' });
      expect(await rows('SELECT actor, state FROM ci_reconciliation_operations WHERE organization_id = $1', [org]))
        .toEqual([{ actor: 'sync:ml_bom', state: 'committed' }, { actor: 'sync:ml_bom', state: 'committed' }]);

      const exported = await request(app).get(PATH).set(as);
      expect(exported.status).toBe(200);
      const source = property('authoritative_source', 'cyclonedx-ml-bom');
      expect(JSON.parse(exported.text).components).toEqual([
        { ...dataset(), 'bom-ref': stored.dataset['id'], properties: [...dataset().properties, source] },
        { ...model(), 'bom-ref': stored.model['id'], properties: [...model().properties, source] },
      ]);

      const before = await snapshot();
      const again = await post(as, exported.text);
      expect(again.status).toBe(200);
      expect(again.body.components).toEqual([
        { index: 0, ci_id: stored.dataset['id'], action: 'unchanged' }, { index: 1, ci_id: stored.model['id'], action: 'unchanged' }]);
      expect(await snapshot()).toEqual(before);
    });

    it('updates a changed model in place', async () => {
      const { org, as } = tenant();
      await post(as, bom([model()]));
      const res = await post(as, bom([model({ version: '2.2.0' })]));
      expect(res.body.components).toEqual([{ index: 0, ci_id: await modelId(org), action: 'updated' }]);
      expect(ciNodes(org)).toEqual([expect.objectContaining({ model_version: '2.2.0', framework: 'pytorch' })]);
    });

    it('lists components of other types as skipped and imports the rest', async () => {
      const { org, as } = tenant();
      const res = await post(as, bom([{ type: 'library', name: 'torch' }, model(), { type: 'application', name: 'app' }]));
      expect(res.status).toBe(200);
      expect(res.body.components).toEqual([
        { index: 0, action: 'skipped', reason: 'unsupported_component_type' },
        { index: 1, ci_id: await modelId(org), action: 'created' },
        { index: 2, action: 'skipped', reason: 'unsupported_component_type' }]);
      expect(ciNodes(org)).toHaveLength(1);
    });

    it('accepts a BOM without components', async () => {
      const { org, as } = tenant();
      const res = await post(as, { bomFormat: 'CycloneDX', specVersion: '1.7' });
      expect([res.status, res.body]).toEqual([200, { success: true, components: [] }]);
      expect(ciNodes(org)).toEqual([]);
    });

    it('takes from the file only the values it names: no authoritative_source, other hash algorithm or unknown property', async () => {
      const { org, as } = tenant();
      const res = await post(as, bom([model({
        hashes: [{ alg: 'SHA-1', content: 'c'.repeat(40) }, { alg: 'SHA-256', content: DIGEST.toUpperCase() },
          { alg: 'SHA-256', content: DIGEST }],
        properties: [property('profile', 'chat'), property('authoritative_source', 'happylab-c4'),
          property('authoritative_source', 'hivecell-c8'), property('dataset_id', 'ignored'), property('note', 'ignored'),
          { name: 'profile', value: 'ignored' }],
      })]));
      expect(res.status).toBe(200);
      expect(Object.keys(ciNodes(org)[0]!).filter(key => ['dataset_id', 'note', 'bom-ref'].includes(key))).toEqual([]);
      expect(ciNodes(org)[0]).toMatchObject({ profile: 'chat', authoritative_source: 'cyclonedx-ml-bom', weights_hash: `sha256:${DIGEST}` });
    });
  });

  describe('absent and blank fields', () => {
    it('stores nothing for an absent or blank field and invents no lifecycle', async () => {
      const { org, as } = tenant();
      const res = await post(as, { bomFormat: 'CycloneDX', specVersion: '1.7', components: [
        { type: 'machine-learning-model', name: 'org/model-large', version: '  ',
          properties: [property('profile', 'chat'), property('framework', ''), property('lifecycle', ' '), { name: 'happycmdb:inference_runtime' }] },
        { type: 'data', name: 'bare', version: '1', properties: [property('dataset_id', 'bare-1')] },
      ] });
      expect(res.status).toBe(200);
      const absent = ['model_version', 'weights_hash', 'framework', 'inference_runtime', 'lifecycle', 'ml_bom_as_of'];
      for (const node of ciNodes(org)) expect(Object.keys(node).filter(key => absent.includes(key))).toEqual([]);
      const exported = JSON.parse((await request(app).get(PATH).set(as)).text).components;
      expect(exported.map((c: { properties: Array<{ name: string }> }) => c.properties.map(p => p.name))).toEqual([
        ['happycmdb:dataset_id', 'happycmdb:authoritative_source'], ['happycmdb:profile', 'happycmdb:authoritative_source']]);
      expect(exported[1]).not.toHaveProperty('version');
    });

    it('keeps a stored value when a later import omits the field', async () => {
      const { org, as } = tenant();
      await post(as, bom([model(), dataset()]));
      const before = await snapshot();
      const res = await post(as, { bomFormat: 'CycloneDX', specVersion: '1.7', components: [
        { type: 'machine-learning-model', name: 'org/model-large', properties: [property('profile', 'chat')] },
        { type: 'data', name: 'Support corpus', version: '2026-01', properties: [property('dataset_id', 'corpus-1')] },
      ] });
      expect(res.body.components.map((c: { action: string }) => c.action)).toEqual(['unchanged', 'unchanged']);
      expect(await snapshot()).toEqual(before);
      await post(as, bom([model({ version: '3', hashes: undefined, properties: [property('profile', 'chat')] })]));
      expect(ciNode(org, 'model_id', 'org/model-large')).toMatchObject({ model_version: '3', weights_hash: `sha256:${DIGEST}`,
        framework: 'pytorch', inference_runtime: 'vllm', lifecycle: 'live' });
    });
  });

  describe('a CI another source holds', () => {
    it('refuses the whole file with 409 when another source holds a named model, a CI stating no source included, and writes nothing', async () => {
      const { org, as } = tenant();
      const c4 = await writer().upsert(org, 'c4_releases', MODEL_WRITE);
      const unsourced = await writer().inspect(org, 'ml_bom', { class: 'ai-dataset', name: 'x', attributes: { dataset_id: 'corpus-1', dataset_version: '2026-01' } });
      mockGraph.nodes.set(unsourced.ciId, { id: unsourced.ciId, organization_id: org, type: 'ai-dataset', name: 'x', incarnation_id: randomUUID() });
      const before = await snapshot();

      const res = await post(as, bom([other(), model(), dataset()]));

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ success: false, code: 'source_conflict' });
      expect(res.body.conflicts).toEqual([{ index: 1, ci_id: c4.ciId, source: 'happylab-c4' }, { index: 2, ci_id: unsourced.ciId }]);
      expect(res.body).not.toHaveProperty('written');
      expect(await snapshot()).toEqual(before);
    });

    it('does not overwrite a model another source creates after the pre-check: 409 lists what was already written', async () => {
      const { org, as } = tenant();
      await post(as, bom([dataset()]));
      const id = await modelId(org);
      const theirs = held(org, id, 'happylab-c4');
      intrude(isPropertiesRead(id), () => mockGraph.nodes.set(id, { ...theirs }), 2); // after the pre-check, before the write
      const res = await post(as, bom([dataset(), other(), model()]));

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'source_conflict', conflicts: [{ index: 2, ci_id: id, source: 'happylab-c4' }] });
      expect(res.body.written).toEqual([{ index: 1, ci_id: ciNode(org, 'model_id', 'org/other-model')!['id'], action: 'created' }]);
      expect(mockGraph.nodes.get(id)).toEqual(theirs);
      expect(await journalStates(id)).toEqual([]);
    });

    it('does not overwrite a model another source takes between the writer reading it and writing it', async () => {
      const { org, as } = tenant();
      await post(as, bom([model()]));
      const id = await modelId(org);
      intrude(isPropertiesRead(id), () => Object.assign(mockGraph.nodes.get(id)!, { authoritative_source: 'happylab-c4',
        framework: 'their-framework' }), 3); // the read the journaled plan makes
      const before = await snapshot();

      const res = await post(as, bom([model({ version: '9' })]));

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'source_conflict', conflicts: [{ index: 0, ci_id: id, source: 'happylab-c4' }], written: [] });
      expect(mockGraph.nodes.get(id)).toMatchObject({ authoritative_source: 'happylab-c4', framework: 'their-framework', model_version: '2.1.0' });
      expect(await snapshot()).toMatchObject({ graphWrites: before.graphWrites, audit: before.audit });
      expect(await journalStates(id)).toEqual(['committed', 'aborted']);
    });

    it('does not overwrite a model another source creates first, when the create collides', async () => {
      const { org, as } = tenant();
      const id = await modelId(org);
      const theirs = held(org, id, 'happylab-c4');
      intrude(isCreate(id), () => mockGraph.nodes.set(id, { ...theirs }));
      const res = await post(as, bom([model()]));

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'source_conflict', conflicts: [{ index: 0, ci_id: id, source: 'happylab-c4' }] });
      expect(mockGraph.nodes.get(id)).toEqual(theirs);
      expect(await journalStates(id)).toEqual(['aborted']);
    });

    it('reports unchanged when the create collides with the same import', async () => {
      const first = tenant();
      await post(first.as, bom([model()]));
      const { org, as } = tenant();
      const id = await modelId(org);
      const same = { ...mockGraph.nodes.get(await modelId(first.org))!, id, organization_id: org };
      intrude(isCreate(id), () => mockGraph.nodes.set(id, same));
      const audit = (await snapshot()).audit;

      const res = await post(as, bom([model()]));

      expect(res.body.components).toEqual([{ index: 0, ci_id: id, action: 'unchanged' }]);
      expect((await snapshot()).audit).toBe(audit);
    });

    it('leaves the other sync streams as they were: C4 still writes a model an import created', async () => {
      const { org, as } = tenant();
      await post(as, bom([model()]));
      await expect(writer().upsert(org, 'c4_releases', MODEL_WRITE)).resolves.toMatchObject({ action: 'updated' });
      expect(ciNodes(org)).toEqual([expect.objectContaining({ authoritative_source: 'happylab-c4' })]);
    });

    it('scopes every CI to the organization of the token: the same keys in another organization are other CIs', async () => {
      const theirs = tenant();
      await writer().upsert(theirs.org, 'c4_releases', MODEL_WRITE);
      await post(theirs.as, bom([dataset()]));
      const before = JSON.stringify(ciNodes(theirs.org));
      const mine = tenant();

      const res = await post(mine.as, bom([model(), dataset()]));

      expect(res.body.components.map((c: { action: string }) => c.action)).toEqual(['created', 'created']);
      expect(ciNodes(mine.org)).toHaveLength(2);
      expect(JSON.stringify(ciNodes(theirs.org))).toBe(before);
    });
  });

  describe('rejected components', () => {
    const profileOnly = (value: string) => model({ properties: [property('profile', value)] });
    it.each([
      ['a model without a profile', model({ properties: [] }), 'missing_natural_key'],
      ['a model with a blank profile', profileOnly(' '), 'missing_natural_key'],
      ['a model with a blank name', model({ name: ' ' }), 'missing_natural_key'],
      ['a dataset without a dataset_id', dataset({ properties: [] }), 'missing_natural_key'],
      ['a dataset without a version', dataset({ version: undefined }), 'missing_natural_key'],
      ['a NUL in a name', model({ name: 'a\u0000b' }), 'unstorable_value'],
      ['an unpaired surrogate in a property', profileOnly('a\ud800'), 'unstorable_value'],
      ['an unpaired surrogate in a version', dataset({ version: '\udc00' }), 'unstorable_value'],
      ['a property twice', model({ properties: [property('profile', 'chat'), property('profile', 'code')] }), 'duplicate_property'],
      ['a dataset property twice', dataset({ properties: [property('dataset_id', 'a'), property('dataset_id', 'a')] }), 'duplicate_property'],
      ['a SHA-256 of the wrong length', model({ hashes: [{ alg: 'SHA-256', content: 'a'.repeat(40) }] }), 'invalid_sha256'],
      ['two different SHA-256 hashes', model({ hashes: [{ alg: 'SHA-256', content: DIGEST }, { alg: 'SHA-256', content: 'cd'.repeat(32) }] }), 'conflicting_sha256'],
      ['a framework over 256 characters', model({ properties: [property('profile', 'chat'), property('framework', 'f'.repeat(257))] }), 'refused_by_writer'],
      ['a model version over 256 characters', model({ version: 'v'.repeat(257) }), 'refused_by_writer'],
      ['a lifecycle other than live or retired', model({ properties: [property('profile', 'chat'), property('lifecycle', 'planned')] }), 'refused_by_writer'],
      ['a CI name over 500 characters', dataset({ name: 'n'.repeat(501) }), 'refused_by_writer'],
      ['a blank dataset name', dataset({ name: ' ' }), 'refused_by_writer'],
    ])('rejects %s with 422 by index and reason, and writes nothing', async (_label, component, reason) => {
      const { as } = tenant();
      const before = await snapshot();

      const res = await post(as, bom([other(), component]));

      expect(res.status).toBe(422);
      expect(res.body).toEqual({ success: false, error: 'Unprocessable Entity', code: 'rejected_components',
        message: 'Nothing was imported', rejected: [{ index: 1, reason }] });
      expect(await snapshot()).toEqual(before);
    });

    it('rejects a component whose CI id holds a CI of another class, and writes nothing', async () => {
      const { org, as } = tenant();
      const id = await modelId(org);
      mockGraph.nodes.set(id, { ...held(org, id, 'cyclonedx-ml-bom'), type: 'server' });
      const before = await snapshot();

      const res = await post(as, bom([other(), model()]));

      expect(res.status).toBe(422);
      expect(res.body.rejected).toEqual([{ index: 1, reason: 'refused_by_writer' }]);
      expect(await snapshot()).toEqual(before);
    });

    it('rejects every component naming the same CI, and lists all rejections in file order, ahead of any source conflict', async () => {
      const { org, as } = tenant();
      await writer().upsert(org, 'c4_releases', MODEL_WRITE);
      const before = await snapshot();
      const res = await post(as, bom([
        dataset({ name: 'n'.repeat(501), properties: [property('dataset_id', 'long')] }),
        // Identical components would already fail the schema (uniqueItems), so each pair differs outside its key.
        dataset(), dataset({ name: 'again' }), other(), model({ name: 'org/other-model', version: '9' }), model(),
        model({ name: 'org/third', properties: [] }),
      ]));
      expect(res.status).toBe(422);
      expect(res.body.rejected).toEqual([{ index: 0, reason: 'refused_by_writer' }, { index: 1, reason: 'duplicate_natural_key' },
        { index: 2, reason: 'duplicate_natural_key' }, { index: 3, reason: 'duplicate_natural_key' },
        { index: 4, reason: 'duplicate_natural_key' }, { index: 6, reason: 'missing_natural_key' }]);
      expect(await snapshot()).toEqual(before);
    });

    it('does not mistake a model and a dataset with equal key strings for one CI', async () => {
      const { as } = tenant();
      const res = await post(as, bom([model({ name: 'x', properties: [property('profile', 'y')] }),
        dataset({ version: 'y', properties: [property('dataset_id', 'x')] })]));
      expect(res.body.components.map((c: { action: string }) => c.action)).toEqual(['created', 'created']);
    });

    it('never echoes a rejected value', async () => {
      const { as } = tenant();
      const res = await post(as, bom([model({ properties: [property('profile', 'chat'), property('lifecycle', 'test-marker-value')] })]));
      expect(res.status).toBe(422);
      expect(res.text).not.toContain('test-marker-value');
    });
  });

  describe('refused bodies', () => {
    const nested = (depth: number): unknown => (depth === 1 ? [] : [nested(depth - 1)]);
    const members = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, 1]));
    const refused = async (body: unknown, status: number, code?: string, type = MEDIA) => {
      const { as } = tenant();
      const before = await snapshot();
      const res = await post(as, body, type);
      expect([res.status, res.body.code]).toEqual([status, code]);
      expect(await snapshot()).toEqual(before);
      return res;
    };

    it.each([
      ['malformed JSON', '{"specVersion": "1.7",', 'invalid_json'],
      ['an empty body', '', 'invalid_json'],
      ['specVersion 1.6', bom([model()], { specVersion: '1.6' }), 'unsupported_spec_version'],
      ['no specVersion', bom([model()], { specVersion: undefined }), 'unsupported_spec_version'],
      ['a JSON null', 'null', 'unsupported_spec_version'],
    ])('answers 400 to %s and writes nothing', (_label, body, code) => refused(body, 400, code));

    it('refuses a body that is not a schema-valid CycloneDX 1.7 BOM with 400 and writes nothing', async () => {
      for (const body of [
        bom([model()], { bomFormat: 'SPDX' }),
        bom([model(), { type: 'data' }]), // no name
        bom([model(), { type: 'ml-model', name: 'x' }]),
        bom([model()], { 'x-extra': 'test-marker-value' }),
        bom([model({ licenses: [{ license: { id: 'test-marker-value' } }] })]), // not an id of the SPDX schema
        bom([model()], { metadata: { timestamp: 'yesterday' } }),
      ]) {
        const res = await refused(body, 400, 'schema_invalid');
        expect(res.text).not.toContain('test-marker-value');
      }
    });

    it.each(['application/json', 'text/plain', 'application/xml', 'application/x-www-form-urlencoded'])(
      'answers 415 to %s and writes nothing', type => refused(JSON.stringify(bom([model()])), 415, 'cyclonedx_json_required', type));

    it('accepts a body of exactly 1 MiB and answers 413 to one byte more', async () => {
      const body = JSON.stringify(bom([model()]));
      const padded = body + ' '.repeat(1_048_576 - body.length);
      await refused(`${padded} `, 413);
      expect((await post(tenant().as, padded)).status).toBe(200);
    });

    it('refuses arrays and objects over 1000 members and nesting over 32 before validating the schema', async () => {
      const ignored = (count: number) => Array.from({ length: count }, (_, i) => property(`ignored_${i}`, 'x'));
      const full = [property('profile', 'chat'), ...ignored(999)];
      expect((await post(tenant().as, bom([model({ properties: full })]))).status).toBe(200);
      await refused(bom([model({ properties: [...full, property('one_more', 'x')] })]), 400, 'document_too_complex');
      // At the limit these pass the shape check and fail the schema; over it they are refused before the schema.
      await refused(bom([model()], { extra: members(1000) }), 400, 'schema_invalid');
      await refused(bom([model()], { extra: members(1001) }), 400, 'document_too_complex');
      await refused(bom([model()], { extra: nested(32) }), 400, 'schema_invalid');
      await refused(bom([model()], { extra: nested(33) }), 400, 'document_too_complex');
    });

    const list = <T>(count: number, member: (i: number) => T): T[] => Array.from({ length: count }, (_, i) => member(i));

    it('refuses two members equal but for the order of their keys with 400 and writes nothing', async () => {
      await refused(bom([model()], { vulnerabilities: [
        { id: 'a', proofOfConcept: { reproductionSteps: 'b', environment: 'c' } },
        { proofOfConcept: { environment: 'c', reproductionSteps: 'b' }, id: 'a' }] }), 400, 'schema_invalid');
    });

    it('accepts 80 vulnerabilities of 1000 affects each, every array within its limit', async () => {
      // Base 36 keeps the document within 1 MiB.
      const vulnerabilities = list(80, v => ({ id: `${v}`, affects: list(1000, i => ({ ref: i.toString(36) })) }));
      const res = await post(tenant().as, bom([model()], { vulnerabilities }));
      expect([res.status, res.body.components?.length]).toEqual([200, 1]);
    }, 120_000);

    it('accepts one full array of 1000 components', async () => {
      const res = await post(tenant().as, bom(list(1000, i => ({ type: 'library', name: `${i}` }))));
      expect([res.status, res.body.components?.length]).toEqual([200, 1000]);
    });
  });

  describe('who may import', () => {
    it.each([
      ['no token', () => ({}), 401, undefined],
      ['a user without an organization', () => user(undefined), 403, 'ORGANIZATION_REQUIRED'],
      ['a viewer', () => user(randomUUID(), 'viewer'), 403, 'PERMISSION_REQUIRED'],
    ])('refuses %s and writes nothing', async (_label, caller, status, code) => {
      const before = await snapshot();
      const res = await post(caller(), bom([model()]));
      expect([res.status, res.body.code]).toEqual([status, code]);
      expect(await snapshot()).toEqual(before);
    });

    it('takes the organization only from the token: any query parameter is 400 and writes nothing', async () => {
      const { as } = tenant();
      const before = await snapshot();
      for (const query of [`organization_id=${randomUUID()}`, 'dry_run=true']) {
        const res = await request(app).post(`${PATH}?${query}`).set(as).set('Content-Type', MEDIA).send(JSON.stringify(bom([model()])));
        expect([res.status, res.body.code]).toEqual([400, 'unexpected_query']);
      }
      expect(await snapshot()).toEqual(before);
    });
  });

  describe('who imported, in the log', () => {
    const file = () => bom([dataset(), other(), model(), { type: 'library', name: 'torch' }]);
    let info: jest.SpyInstance;
    beforeEach(() => { info = jest.spyOn(logger, 'info'); });
    afterEach(() => { info.mockRestore(); });
    const importLines = () => info.mock.calls.filter(([message]) => String(message).startsWith('ML-BOM'));

    it.each([
      ['409, another source taking a CI while the import writes', 409, (org: string, id: string) =>
        intrude(isPropertiesRead(id), () => mockGraph.nodes.set(id, held(org, id, 'happylab-c4')), 2)],
      ['503, a journal error', 503, (_org: string, id: string) =>
        intrude(isCreate(id), () => { throw new Error('connection lost'); })],
      ['500, the graph failing to answer', 500, (_org: string, id: string) =>
        intrude(isPropertiesRead(id), () => { throw new Error('test-marker-value'); }, 2)],
    ])('names the uploader, the organization and the counts so far, and no submitted value, on a partial import ending in %s',
      async (_label, status, fail) => {
        const { org, as, userId } = tenant();
        await post(as, bom([dataset()]));
        fail(org, await modelId(org));
        info.mockClear();

        const res = await post(as, file());

        expect(res.status).toBe(status);
        expect(ciNode(org, 'model_id', 'org/other-model')).toBeDefined(); // the write the line accounts for
        expect(importLines()).toEqual([['ML-BOM import stopped',
          { organization_id: org, user_id: userId, created: 1, updated: 0, unchanged: 1, skipped: 1 }]]);
      });

    it('names the uploader, the organization and the counts on a completed import', async () => {
      const { org, as, userId } = tenant();
      await post(as, bom([dataset()]));
      info.mockClear();
      expect((await post(as, file())).status).toBe(200);
      expect(importLines()).toEqual([['ML-BOM imported',
        { organization_id: org, user_id: userId, created: 2, updated: 0, unchanged: 1, skipped: 1 }]]);
    });
  });

  describe('store failures', () => {
    it('answers 500 with fixed text when the graph cannot be read, and writes nothing', async () => {
      const { org, as } = tenant();
      const id = await modelId(org);
      intrude(isPropertiesRead(id), () => { throw new Error('test-marker-value'); });
      const before = await snapshot();
      const res = await post(as, bom([model()]));
      expect([res.status, res.body]).toEqual([500, { success: false, error: 'Failed to import ML-BOM', message: 'Internal error' }]);
      expect(await snapshot()).toEqual(before);
    });

    it('answers 503 when a graph write has an unknown outcome, and 409 while that operation is unfinished', async () => {
      const { org, as } = tenant();
      const id = await modelId(org);
      intrude(isCreate(id), () => { throw new Error('connection lost'); });
      const res = await post(as, bom([model()]));
      expect([res.status, res.body.error]).toEqual([503, 'Service Unavailable']);
      expect(await journalStates(id)).toEqual(['pending']);
      const again = await post(as, bom([model()]));
      expect([again.status, again.body.code]).toEqual([409, undefined]);
      expect(ciNodes(org)).toEqual([]);
    });
  });
});

/** HAP-3637: the `uniqueItems` that replaces Ajv's, which compared every pair of members deeply. */
describe('uniqueItems of the ML-BOM validator', () => {
  /** Arrays at any depth must hold distinct members, as the CycloneDX arrays do through their `$ref`s. */
  const EVERY_ARRAY = { uniqueItems: true, items: { $ref: '#' }, additionalProperties: { $ref: '#' } };
  const unique = compileBomSchema<unknown>(EVERY_ARRAY);
  const stock = new Ajv({ strict: false }).compile(EVERY_ARRAY);
  /** Only the outermost array is checked: the arrays it holds are told apart without being checked themselves. */
  const OUTER_ARRAY = { uniqueItems: true };
  const uniqueOuter = compileBomSchema<unknown>(OUTER_ARRAY);
  const stockOuter = new Ajv({ strict: false }).compile(OUTER_ARRAY);
  const answersOf = (document: unknown): boolean[] =>
    [unique(document), stock(document), uniqueOuter(document), stockOuter(document)];

  // JSON text, so that 1.0, -0, `__proto__` and lone surrogates reach the validator as an upload's do.
  it.each([
    ['objects with the same keys in another order', '{"a":1,"b":[{"c":2,"d":3}]}', '{"b":[{"d":3,"c":2}],"a":1}'],
    ['1 and 1.0', '1', '1.0'],
    ['1e2 and 100', '1e2', '100'],
    ['0 and -0', '0', '-0'],
    ['equal strings', '"a"', '"a"'],
    ['equal arrays', '[1,[2]]', '[1,[2]]'],
    ['equal one-member arrays', '[[1]]', '[[1]]'],
    ['equal objects under a __proto__ key', '{"__proto__":1}', '{"__proto__":1}'],
    ['the same lone surrogate', '"\\ud800"', '"\\ud800"'],
  ])('refuses %s, as stock Ajv does', (_label, a, b) => {
    expect(answersOf(JSON.parse(`[${a},${b}]`))).toEqual([false, false, false, false]);
  });

  it.each([
    ['1 and "1"', '1', '"1"'],
    ['null and false', 'null', 'false'],
    ['null and 0', 'null', '0'],
    ['null and ""', 'null', '""'],
    ['false and 0', 'false', '0'],
    ['false and ""', 'false', '""'],
    ['0 and ""', '0', '""'],
    ['null and "null"', 'null', '"null"'],
    ['true and "true"', 'true', '"true"'],
    ['[1,2] and [2,1]', '[1,2]', '[2,1]'],
    ['[1] and {"0":1}', '[1]', '{"0":1}'],
    ['a one-member array and its member', '[1]', '1'],
    ['one-member arrays of different members', '[1]', '[2]'],
    ['a one-member array nested once and twice', '[1]', '[[1]]'],
    ['[] and {}', '[]', '{}'],
    ['[1,1] spelled as a string', '[1]', '"[1]"'],
    ['two lone surrogates', '"\\ud800"', '"\\udc00"'],
    ['a lone surrogate and the replacement character', '"\\ud800"', '"\\ufffd"'],
    ['a string holding a separator and two strings', '["a,b"]', '["a","b"]'],
    ['a key holding separators and two keys', '{"a:1,b":2}', '{"a":1,"b":2}'],
    ['different values under a __proto__ key', '{"__proto__":1}', '{"__proto__":2}'],
    ['a __proto__ key and no key', '{"__proto__":{}}', '{}'],
  ])('accepts %s, as stock Ajv does', (_label, a, b) => {
    expect(answersOf(JSON.parse(`[${a},${b}]`))).toEqual([true, true, true, true]);
  });

  it('gives equal arrays one id, whether the schema checks them or not', () => {
    // The first member is checked, and remembered; the second is only walked.
    const firstChecked = compileBomSchema<unknown>({ uniqueItems: true, items: [{ uniqueItems: true }] });
    expect(firstChecked([[1, 2], [1, 2]])).toBe(false);
    expect(firstChecked([[7], [7]])).toBe(false);
    expect(firstChecked([[7], [8]])).toBe(true);
  });

  // Stock Ajv reads `constructor` as the object's class, so it calls the first pair unequal; JSON Schema does not.
  it('treats a constructor key as any other key', () => {
    expect(unique(JSON.parse('[{"constructor":{}},{"constructor":{}}]'))).toBe(false);
    expect(unique(JSON.parse('[{"constructor":1},{"constructor":2}]'))).toBe(true);
    expect(unique(JSON.parse('[{"constructor":1},{}]'))).toBe(true);
    expect(unique(JSON.parse('[{"toString":1},{"toString":1}]'))).toBe(false);
  });

  it('tells a string from the array and the object its text could stand for', () => {
    // Every value before the string takes an id, so one of these spells the inner array or object by its members' ids.
    for (const text of ['[0', '{0:1', '[', '{', '0', '1']) {
      expect(unique([['x'], text])).toBe(true);
      expect(unique([{ x: 'y' }, text])).toBe(true);
    }
    // Nor may a key stand for two members: these spell the first object's members by the ids of its values.
    for (const key of ['a:0,b', 'a:1,b', 'a:2,b']) {
      expect(unique([{ a: 1, b: 2 }, { [key]: 2 }])).toBe(true);
    }
  });

  it('allows repeated members under uniqueItems false', () => {
    expect(compileBomSchema<unknown>({ uniqueItems: false })([1, 1, {}, {}])).toBe(true);
  });

  it('gives stock Ajv\'s answer for generated documents', () => {
    let seed = 3637;
    const random = (below: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % below;
    };
    const leaves = [null, false, true, 0, -0, 1, 2.5, '', '0', '1', 'a', 'null', '[0', '\ud800', '__proto__'];
    const keys = ['a', 'b', '0', '__proto__', ''];
    const value = (depth: number): unknown => {
      const kind = depth < 3 ? random(4) : 0;
      if (kind === 2) return Array.from({ length: random(4) }, () => value(depth + 1));
      if (kind === 3) return Object.fromEntries(Array.from({ length: random(3) }, () => [keys[random(keys.length)], value(depth + 1)]));
      return leaves[random(leaves.length)];
    };
    const answers = [{ accepted: 0, refused: 0 }, { accepted: 0, refused: 0 }];
    for (let i = 0; i < 6000; i++) {
      const document = JSON.parse(JSON.stringify(Array.from({ length: random(6) }, () => value(1))));
      const expected = [stock(document), stockOuter(document)];
      expect([document, unique(document), uniqueOuter(document)]).toEqual([document, ...expected]);
      expected.forEach((accepted, schema) => { answers[schema]![accepted ? 'accepted' : 'refused'] += 1; });
    }
    expect(Math.min(...answers.flatMap(answer => [answer.accepted, answer.refused]))).toBeGreaterThan(500);
  });

  it('keeps nothing from one validation for the next, of the same document included', () => {
    const document = [[1], [2]];
    expect(unique(document)).toBe(true);
    document[1]![0] = 1;
    expect(unique(document)).toBe(false);
    document[1]![0] = 2;
    expect(unique(document)).toBe(true);
  });

  describe('work, counted as values visited', () => {
    const cycloneDx = JSON.parse(readFileSync(join(__dirname, '../../../schemas/cyclonedx-1.7/bom-1.7.schema.json'), 'utf8'));
    let visits = 0;
    const isCycloneDx = compileBomSchema<unknown>(cycloneDx, () => { visits += 1; });
    const values = (value: unknown): number =>
      (value !== null && typeof value === 'object' ? Object.values(value).reduce<number>((sum, member) => sum + values(member), 1) : 1);
    const list = (count: number, member: (i: number) => unknown) => Array.from({ length: count }, (_, i) => member(i));
    const library = (name: string, components?: unknown[]) => ({ type: 'library', name, ...(components && { components }) });
    const chain = (depth: number, name: string): unknown => library(name, depth > 1 ? [chain(depth - 1, name)] : undefined);
    const proofOfConcept = Object.fromEntries(list(130, i => [i.toString(36), {}]) as Array<[string, object]>);

    it.each([
      ['1000 vulnerabilities with a large proofOfConcept', 'vulnerabilities',
        list(1000, i => ({ id: `v${i}`, proofOfConcept }))],
      // 15 `components` arrays, one inside the other: the deepest nesting of checked arrays within the depth limit.
      ['200 chains of components 15 deep', 'components', list(200, i => chain(15, `${i}`))],
      ['60 arrays of 1000 affects', 'vulnerabilities',
        list(60, v => ({ id: `${v}`, affects: list(1000, i => ({ ref: i.toString(36) })) }))],
    ])('visits each value of %s once', (_label, field, members) => {
      // As an upload: parsed, so that no two places hold one object.
      const document = JSON.parse(JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.7', [field]: members }));
      visits = 0;
      expect(isCycloneDx(document)).toBe(true);
      // Every value in the one checked array, itself included; the document object and its two strings are in none.
      expect(visits).toBe(values(document[field]));
      expect(visits).toBeLessThanOrEqual(values(document));
    }, 120_000);

    // A 1 MiB upload can be little else than arrays, and a table entry or two for each held the thread past 300 ms.
    it('keeps no table entry for each of the arrays in a part of the document the schema does not check', () => {
      const nested = (depth: number, leaf: number): unknown => (depth > 0 ? [nested(depth - 1, leaf)] : leaf);
      const document = JSON.parse(JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.7',
        vulnerabilities: [{ id: 'v', proofOfConcept: { k: list(500, i => nested(20, i)) } }] }));
      const { set: mapSet } = Map.prototype;
      const { set: weakMapSet } = WeakMap.prototype;
      let entries = 0;
      let accepted = false;
      Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
        entries += 1;
        return mapSet.call(this, key, value) as Map<unknown, unknown>;
      };
      WeakMap.prototype.set = function (this: WeakMap<object, unknown>, key: object, value: unknown) {
        entries += 1;
        return weakMapSet.call(this, key, value) as WeakMap<object, unknown>;
      };
      try {
        accepted = isCycloneDx(document);
      } finally {
        Map.prototype.set = mapSet;
        WeakMap.prototype.set = weakMapSet;
      }
      expect(accepted).toBe(true);
      // 500 distinct leaves and a few other values; the 10,000 arrays would be ten times this bound.
      expect(entries).toBeLessThan(1000);
    });
  });
});
