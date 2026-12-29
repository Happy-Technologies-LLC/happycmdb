// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
/** LH-4: real routes/controllers/SQL on embedded PostgreSQL; identities are test-only. */
import { fork } from 'child_process';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { inspect } from 'util';
import express from 'express';
import request from 'supertest';
import type { Pool } from 'pg';

Object.assign(process.env, {
  JWT_SECRET: randomBytes(32).toString('hex'),
  CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  NEO4J_URI: 'bolt://127.0.0.1:1', NEO4J_USERNAME: 'unused', NEO4J_PASSWORD: 'unused',
  POSTGRES_HOST: '127.0.0.1', POSTGRES_DB: 'unused', POSTGRES_USER: 'unused', POSTGRES_PASSWORD: 'unused',
  REDIS_HOST: '127.0.0.1', KAFKA_CLIENT_ID: 'unused', KAFKA_GROUP_ID: 'unused',
});

const host = fork(join(__dirname, 'fixtures/pglite-host.cjs'), [], { serialization: 'advanced' });
let serial = 0;
const pending = new Map<number, { resolve: (rows: Record<string, unknown>[]) => void; reject: (err: Error) => void }>();
host.on('message', ({ id, rows, error, code }: { id: number; rows: Record<string, unknown>[]; error?: string; code?: string }) => {
  const p = pending.get(id)!;
  pending.delete(id);
  if (error) p.reject(Object.assign(new Error(error), { code }));
  else p.resolve(rows);
});
function sql(text: string, params: unknown[] = [], op: 'query' | 'exec' = 'query'): Promise<Record<string, unknown>[]> {
  const id = serial++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    host.send({ id, op, sql: text, params });
  });
}
const pool = { connect: async () => ({ query: async (text: string, params?: unknown[]) => ({ rows: await sql(text, params) }), release: () => undefined }) };
jest.mock('@cmdb/database', () => ({
  getPostgresClient: () => ({ pool }),
  getUnifiedCredentialService: (pg: unknown) => new (require('../../../../../database/src/postgres/unified-credential.service').UnifiedCredentialService)(pg),
  getCredentialSetService: (pg: unknown) => new (require('../../../../../database/src/postgres/credential-set.service').CredentialSetService)(pg),
  getAuditService: () => ({}),
  getOAuthSubstrate: () => ({}),
  SERVICENOW_PROVIDER_ID: 'servicenow',
}));
jest.mock('bcrypt', () => ({}));
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const identities: Record<string, { _id: string; _username: string; _role: 'operator' | 'admin' | 'viewer' | 'agent'; _enabled: boolean; _organizationId?: string }> = {
  a: { _id: 'a', _username: 'alice', _role: 'operator', _enabled: true, _organizationId: A },
  b: { _id: 'b', _username: 'bob', _role: 'operator', _enabled: true, _organizationId: B },
  c: { _id: 'c', _username: 'carol', _role: 'operator', _enabled: true, _organizationId: B },
  d: { _id: 'd', _username: 'dana', _role: 'operator', _enabled: true, _organizationId: A },
  none: { _id: 'none', _username: 'nora', _role: 'admin', _enabled: true },
  viewer: { _id: 'viewer', _username: 'vicky', _role: 'viewer', _enabled: true, _organizationId: A },
  admin: { _id: 'admin', _username: 'ada', _role: 'admin', _enabled: true, _organizationId: A },
  agent: { _id: 'agent', _username: 'worker', _role: 'agent', _enabled: true, _organizationId: A },
  // Gate-order fixtures: an org-less agent, and identities whose verified subject is the empty string. The repository
  // is this file's existing boundary fixture; the token, middleware and router are real.
  agentNoOrg: { _id: 'agentNoOrg', _username: 'orphan-worker', _role: 'agent', _enabled: true },
  '': { _id: '', _username: 'ownerless', _role: 'operator', _enabled: true, _organizationId: A },
};
jest.mock('../../../auth/neo4j-auth.repository', () => ({
  Neo4jAuthRepository: jest.fn(() => ({ findUserById: async (id: string) => identities[id] ?? null })),
}));
import { declaredResponse, violations } from '../../../openapi/__tests__/spec-schema';
import { loadConfig } from '@cmdb/common';
import { logger, EncryptionService, getEncryptionService } from '@cmdb/common';
import { JWTService } from '../../../auth/jwt.service';
import { getAuthMiddleware } from '../../../auth/auth-bootstrap';
import { unifiedCredentialRoutes } from '../unified-credential.routes';
import { UnifiedCredentialService } from '../../../../../database/src/postgres/unified-credential.service';
import { CredentialSetService } from '../../../../../database/src/postgres/credential-set.service';
import { CredentialCRUDService } from '../../../../../database/src/postgres/credential-services/crud.service';
const migrations = join(__dirname, '../../../../../database/src/postgres/migrations');
const app = express();
app.use(express.json());
app.use('/api/v1', getAuthMiddleware().authenticate());
app.use('/api/v1', unifiedCredentialRoutes);
const jwt = new JWTService(loadConfig().auth.jwt);
const as = (id: string) => ({ Authorization: `Bearer ${jwt.generateAccessToken(id, identities[id]._username, identities[id]._role, identities[id]._organizationId, 0, Math.floor(Date.now() / 1000))}` });
const credential = (name: string) => ({ name, protocol: 'api_key', scope: 'api', credentials: { key: `only-${name}` } });
const missing = '99999999-9999-4999-8999-999999999999';
// Exactly what the router-level gates send today. The agent and owner refusals are bare (no `code`, no `_error` family):
// a later ForbiddenCode for them must change these `toEqual`s on purpose.
const orgRequired = { success: false, error: 'Forbidden', message: 'Organization claim required', _error: 'Forbidden', _message: 'Organization claim required', code: 'ORGANIZATION_REQUIRED' };
const agentRefused = { success: false, error: 'Forbidden', message: 'Credential management requires a human user' };
const ownerRefused = { success: false, error: 'Forbidden', message: 'Verified credential owner required' };
const legacyId = '88888888-8888-4888-8888-888888888888';
let bId: string;
let aId: string;

beforeAll(async () => {
  const baseline = readFileSync(join(migrations, '001_complete_schema.sql'), 'utf8');
  const tables = ['credentials', 'credential_sets'].map(table => {
    const block = baseline.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`));
    if (!block) throw new Error(`Missing ${table} DDL`);
    return block[0];
  });
  await sql(`${tables.join('\n')}
CREATE UNIQUE INDEX idx_credentials_unique_name ON credentials(name, created_by);
CREATE UNIQUE INDEX idx_credential_sets_unique_name ON credential_sets(name, created_by);
-- Mirrors 001 + 018/024: credential_id REFERENCES credentials(id) ON DELETE RESTRICT (fk_discovery_definitions_credential,
-- fk_connector_configurations_credential), while organization_id is a plain nullable UUID the FK does not check.
CREATE TABLE discovery_definitions (credential_id UUID REFERENCES credentials(id) ON DELETE RESTRICT, credential_set_id UUID REFERENCES credential_sets(id) ON DELETE RESTRICT, created_by VARCHAR(255), organization_id UUID);
CREATE TABLE connector_configurations (credential_id UUID REFERENCES credentials(id) ON DELETE RESTRICT, created_by VARCHAR(255), organization_id UUID);`, [], 'exec');
  await sql(`INSERT INTO credentials (id, name, protocol, scope, credentials, created_by)
    VALUES ($1, 'legacy', 'api_key', 'api', '{"key":"legacy-secret"}', 'a')`, [legacyId]);
  await sql(readFileSync(join(migrations, '021_credential_organization_scope.sql'), 'utf8'), [], 'exec');
  const b = await request(app).post('/api/v1/credentials').set(as('b')).send(credential('B-private'));
  expect(b.status).toBe(201);
  bId = b.body.data.id;
  const a = await request(app).post('/api/v1/credentials').set(as('a')).send(credential('A-private'));
  expect(a.status).toBe(201);
  aId = a.body.data.id;
});
afterAll(() => host.kill());

it('org A and same-org nonowner cannot enumerate or read B; B owner reads redacted', async () => {
  for (const principal of ['a', 'c']) {
    const list = await request(app).get('/api/v1/credentials').set(as(principal));
    expect(list.status).toBe(200);
    expect(list.body.data.map((item: { id: string }) => item.id)).not.toContain(bId);
    const foreign = await request(app).get(`/api/v1/credentials/${bId}`).set(as(principal));
    const absent = await request(app).get(`/api/v1/credentials/${missing}`).set(as(principal));
    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual(absent.body);
  }
  const owned = await request(app).get(`/api/v1/credentials/${bId}`).set(as('b'));
  expect(owned.status).toBe(200);
  expect(owned.body.data.credentials).toBe('***REDACTED***');
  expect(JSON.stringify(owned.body)).not.toContain('only-B-private');
  expect((await request(app).get('/api/v1/credentials').set(as('a'))).body.data.map((row: { id: string }) => row.id)).toEqual([aId]);
  const legacy = await request(app).get(`/api/v1/credentials/${legacyId}`).set(as('a'));
  expect(legacy.status).toBe(404);
  expect(legacy.body).toEqual((await request(app).get(`/api/v1/credentials/${missing}`).set(as('a'))).body);
  const beforeOAuthSql = serial;
  const refused = { success: false, error: 'Forbidden', message: 'Credential OAuth is unavailable' };
  for (const principal of ['a', 'b', 'none', 'agent']) {
    for (const id of [aId, bId, missing]) {
      const response = await request(app).post(`/api/v1/credentials/${id}/oauth/authorize`).set(as(principal)).send({});
      expect(response.status).toBe(403);
      expect(response.body).toEqual(refused);
    }
    const callback = await request(app).get('/api/v1/credentials/oauth/callback?state=fake&code=fake').set(as(principal));
    expect(callback.status).toBe(403);
    expect(callback.body).toEqual(refused);
  }
  expect(serial).toBe(beforeOAuthSql);
});

it('foreign and missing writes/deletes are indistinguishable with no mutation; owner succeeds', async () => {
  const before = await sql('SELECT credentials::text AS encrypted FROM credentials WHERE id = $1', [bId]);
  // Same-org references by the owner (b) and by same-org non-owner c all block the delete and are all counted.
  await sql(`INSERT INTO discovery_definitions (credential_id, created_by, organization_id) VALUES ($1, 'b', $2), ($1, 'c', $2), ($1, 'c', $2)`, [bId, B]);
  await sql(`INSERT INTO connector_configurations (credential_id, created_by, organization_id) VALUES ($1, 'c', $2)`, [bId, B]);
  for (const principal of ['a', 'c']) {
    const foreignPut = await request(app).put(`/api/v1/credentials/${bId}`).set(as(principal)).send({ credentials: { key: 'poison' } });
    const missingPut = await request(app).put(`/api/v1/credentials/${missing}`).set(as(principal)).send({ credentials: { key: 'poison' } });
    expect(foreignPut.status).toBe(404);
    expect(foreignPut.body).toEqual(missingPut.body);
    const foreignDelete = await request(app).delete(`/api/v1/credentials/${bId}`).set(as(principal));
    const missingDelete = await request(app).delete(`/api/v1/credentials/${missing}`).set(as(principal));
    expect(foreignDelete.status).toBe(404);
    expect(foreignDelete.body).toEqual(missingDelete.body);
  }
  expect(await sql('SELECT credentials::text AS encrypted FROM credentials WHERE id = $1', [bId])).toEqual(before);
  expect((await sql('SELECT name FROM credentials WHERE id = $1', [bId]))[0].name).toBe('B-private');
  const inUse = await request(app).delete(`/api/v1/credentials/${bId}`).set(as('b'));
  expect([inUse.status, inUse.body]).toEqual([409, { success: false, error: 'Conflict', message: 'Cannot delete credential: it is currently used by 3 discovery definition(s) and 1 connector configuration(s)' }]);
  await sql('DELETE FROM discovery_definitions WHERE credential_id = $1', [bId]);
  await sql('DELETE FROM connector_configurations WHERE credential_id = $1', [bId]);
  const ownerPut = await request(app).put(`/api/v1/credentials/${bId}`).set(as('b'))
    .send({ name: 'B-renamed', credentials: { key: 'owner-test-only' } });
  expect(ownerPut.status).toBe(200);
  expect(ownerPut.body.data.credentials).toBe('***REDACTED***');
  expect(await sql('SELECT credentials::text AS encrypted FROM credentials WHERE id = $1', [bId])).not.toEqual(before);
  expect((await request(app).delete(`/api/v1/credentials/${bId}`).set(as('b'))).status).toBe(204);
  expect(await sql('SELECT id FROM credentials WHERE id = $1', [bId])).toEqual([]);
});

// The FK on credential_id (001, ON DELETE RESTRICT) checks no organization, so a row of another organization (or with a
// NULL organization) can reference any credential id. Such a row is neither counted nor reported (list and 409 alike),
// but the FK still refuses the delete: the refusal is the count-free 409, never a 500 (documented residual existence bit).
it('list counts and the 409 count same-organization references only; a foreign reference still refuses the delete without counts', async () => {
  const created = await request(app).post('/api/v1/credentials').set(as('a')).send(credential('A-referenced'));
  expect(created.status).toBe(201);
  const id = created.body.data.id as string;
  const listed = async () => {
    const row = (await request(app).get('/api/v1/credentials').set(as('a'))).body.data.find((item: { id: string }) => item.id === id);
    return [row.usage_count, row.connector_usage_count];
  };
  await sql(`INSERT INTO discovery_definitions (credential_id, created_by, organization_id) VALUES ($1, 'b', $2), ($1, 'b', $2), ($1, 'legacy', NULL)`, [id, B]);
  await sql(`INSERT INTO connector_configurations (credential_id, created_by, organization_id) VALUES ($1, 'b', $2)`, [id, B]);
  await sql(`INSERT INTO credential_sets (name, credential_ids, created_by, organization_id) VALUES ('B-set', ARRAY[$1]::uuid[], 'b', $2)`, [id, B]);
  expect(await listed()).toEqual([0, 0]);

  // Same-org references by another user (d) are counted, by the list and by the refusal alike.
  await sql(`INSERT INTO discovery_definitions (credential_id, created_by, organization_id) VALUES ($1, 'd', $2), ($1, 'a', $2)`, [id, A]);
  await sql(`INSERT INTO connector_configurations (credential_id, created_by, organization_id) VALUES ($1, NULL, $2)`, [id, A]);
  expect(await listed()).toEqual([2, 1]);
  const refused = await request(app).delete(`/api/v1/credentials/${id}`).set(as('a'));
  expect([refused.status, refused.body]).toEqual([409, { success: false, error: 'Conflict', message: 'Cannot delete credential: it is currently used by 2 discovery definition(s) and 1 connector configuration(s)' }]);

  await sql(`DELETE FROM discovery_definitions WHERE credential_id = $1 AND organization_id = $2`, [id, A]);
  await sql(`DELETE FROM connector_configurations WHERE credential_id = $1 AND organization_id = $2`, [id, A]);
  expect(await listed()).toEqual([0, 0]);
  const countFree = { success: false, error: 'Conflict', message: 'Cannot delete credential: it is currently in use' };
  const fkRefused = await request(app).delete(`/api/v1/credentials/${id}`).set(as('a'));
  expect([fkRefused.status, fkRefused.body]).toEqual([409, countFree]);
  expect(await sql('SELECT id FROM credentials WHERE id = $1', [id])).toEqual([{ id }]);

  await sql('DELETE FROM discovery_definitions WHERE credential_id = $1', [id]);
  await sql('DELETE FROM connector_configurations WHERE credential_id = $1', [id]);
  expect((await request(app).delete(`/api/v1/credentials/${id}`).set(as('a'))).status).toBe(204);
  await sql('DELETE FROM credential_sets WHERE $1 = ANY(credential_ids)', [id]);
});

it('rejects org-less identities before SQL and prevents match/rank/validate enumeration', async () => {
  const orgLess = await request(app).get('/api/v1/credentials').set(as('none'));
  expect([orgLess.status, orgLess.body]).toEqual([403, orgRequired]);
  expect((await request(app).post('/api/v1/credentials/rank').set(as('none')).send({})).status).toBe(403);
  expect((await request(app).post('/api/v1/credentials/match').set(as('none')).send({})).status).toBe(403);
  expect((await request(app).post(`/api/v1/credentials/${aId}/validate`).set(as('none')).send({})).status).toBe(403);
  expect((await request(app).post(`/api/v1/credentials/${aId}/oauth/authorize`).set(as('none')).send({})).status).toBe(403);
  const ranked = await request(app).post('/api/v1/credentials/rank').set(as('a')).send({});
  expect(ranked.body.data.map((result: { credential: { id: string } }) => result.credential.id)).toEqual([aId]);
  expect((await request(app).post('/api/v1/credentials/rank').set(as('d')).send({})).body.data).toEqual([]);
  expect(ranked.body.data[0].credential.credentials).toBe('***REDACTED***');
  const matched = await request(app).post('/api/v1/credentials/match').set(as('a')).send({});
  expect(matched.body.data.credential.id).toBe(aId);
  expect(matched.body.data.credential.credentials).toBe('***REDACTED***');
  expect(JSON.stringify(matched.body)).not.toContain('only-A-private');
  expect((await request(app).post('/api/v1/credentials/match').set(as('d')).send({})).status).toBe(404);
  const validation = await request(app).post(`/api/v1/credentials/${aId}/validate`).set(as('b')).send({});
  const absentValidation = await request(app).post(`/api/v1/credentials/${missing}/validate`).set(as('b')).send({});
  expect(validation.status).toBe(404);
  expect(validation.body).toEqual(absentValidation.body);
  expect((await request(app).post(`/api/v1/credentials/${aId}/validate`).set(as('d')).send({})).body).toEqual(
    (await request(app).post(`/api/v1/credentials/${missing}/validate`).set(as('d')).send({})).body
  );
  expect((await sql('SELECT validation_status FROM credentials WHERE id = $1', [aId]))[0].validation_status).toBeNull();
  const ownedValidation = await request(app).post(`/api/v1/credentials/${aId}/validate`).set(as('a')).send({});
  expect(ownedValidation.body.data.valid).toBe(true);
});

it('requires authentication, an organization and write permission before credential mutation', async () => {
  expect((await request(app).get('/api/v1/credentials')).status).toBe(401);
  const orgLessCreate = await request(app).post('/api/v1/credentials').set(as('none')).send(credential('forbidden'));
  expect([orgLessCreate.status, orgLessCreate.body]).toEqual([403, orgRequired]);
  expect((await request(app).put(`/api/v1/credentials/${aId}`).set(as('viewer')).send({ name: 'forbidden' })).status).toBe(403);
  const agentCreate = await request(app).post('/api/v1/credentials').set(as('agent')).send(credential('agent-forbidden'));
  expect([agentCreate.status, agentCreate.body]).toEqual([403, agentRefused]);
  const agentList = await request(app).get('/api/v1/credentials').set(as('agent'));
  expect([agentList.status, agentList.body]).toEqual([403, agentRefused]);
  expect((await sql('SELECT name FROM credentials WHERE id = $1', [aId]))[0].name).toBe('A-private');
});

it('router gates refuse an agent, an org-less agent and an ownerless subject with their own bodies, in order, before any SQL', async () => {
  const beforeSql = serial;
  // Both mount points, a different path under each: the inline agent gate covers /credentials and /credential-sets.
  const agentMatch = await request(app).post('/api/v1/credentials/match').set(as('agent')).send({});
  expect([agentMatch.status, agentMatch.body]).toEqual([403, agentRefused]);
  const agentSets = await request(app).get('/api/v1/credential-sets').set(as('agent'));
  expect([agentSets.status, agentSets.body]).toEqual([403, agentRefused]);
  // Order: requireOrganization() runs before the inline gate, so an org-less agent gets the organization body.
  for (const [verb, path] of [['get', '/credentials'], ['post', '/credentials/match'], ['get', '/credential-sets']] as const) {
    const response = await request(app)[verb](`/api/v1${path}`).set(as('agentNoOrg')).send({});
    expect([path, response.status, response.body]).toEqual([path, 403, orgRequired]);
  }
  // The owner check runs before the agent check: an empty verified subject is refused as ownerless, even as an agent.
  const ownerless = await request(app).get('/api/v1/credentials').set(as(''));
  expect([ownerless.status, ownerless.body]).toEqual([403, ownerRefused]);
  const ownerlessSets = await request(app).get('/api/v1/credential-sets').set(as(''));
  expect([ownerlessSets.status, ownerlessSets.body]).toEqual([403, ownerRefused]);
  identities[''] = { ...identities[''], _role: 'agent' };
  try {
    const ownerlessAgent = await request(app).get('/api/v1/credentials').set(as(''));
    expect([ownerlessAgent.status, ownerlessAgent.body]).toEqual([403, ownerRefused]);
  } finally {
    identities[''] = { ...identities[''], _role: 'operator' };
  }
  expect(serial).toBe(beforeSql);
});

it('HAP-514: a viewer owner cannot validate a credential or select a set before any SQL; with write permission the owner can', async () => {
  const viewer = identities.viewer;
  viewer._role = 'operator';
  const credId: string = (await request(app).post('/api/v1/credentials').set(as('viewer')).send(credential('V-private'))).body.data.id;
  const setId: string = (await request(app).post('/api/v1/credential-sets').set(as('viewer'))
    .send({ name: 'V-set', credential_ids: [credId] })).body.data.id;
  const callAs = async (role: 'operator' | 'viewer') => {
    viewer._role = role;
    const validate = await request(app).post(`/api/v1/credentials/${credId}/validate`).set(as('viewer')).send({});
    const select = await request(app).post(`/api/v1/credential-sets/${setId}/select`).set(as('viewer')).send({});
    return { validate, select };
  };
  const stamp = () => sql('SELECT validation_status, last_validated_at FROM credentials WHERE id = $1', [credId]);
  try {
    const beforeSql = serial;
    const refused = await callAs('viewer');
    const denied = expect.objectContaining({ _error: 'Forbidden', _message: "Permission 'write' required", code: 'PERMISSION_REQUIRED' });
    expect([refused.validate.status, refused.validate.body, refused.select.status, refused.select.body]).toEqual([403, denied, 403, denied]);
    expect(serial).toBe(beforeSql);
    expect(await stamp()).toEqual([{ validation_status: null, last_validated_at: null }]);
    const allowed = await callAs('operator');
    expect([allowed.validate.status, allowed.validate.body.data.valid, allowed.select.status]).toEqual([200, true, 200]);
    expect(allowed.select.body.data.map((c: { id: string; credentials: string }) => [c.id, c.credentials])).toEqual([[credId, '***REDACTED***']]);
    expect((await stamp())[0].validation_status).toBe('valid');
  } finally {
    viewer._role = 'viewer';
    await sql('DELETE FROM credential_sets WHERE id = $1', [setId]);
    await sql('DELETE FROM credentials WHERE id = $1', [credId]);
  }
});

// One row per route registered in unified-credential.routes.ts. `write` routes sit behind requirePermission('write');
// `oauth` routes refuse every authenticated caller; `read` routes are open to a viewer owner.
type Verb = 'get' | 'post' | 'put' | 'delete';
const routeTable: { verb: Verb; path: string; kind: 'read' | 'write' | 'oauth' }[] = [
  { verb: 'post', path: '/credentials/:id/oauth/authorize', kind: 'oauth' },
  { verb: 'get', path: '/credentials/oauth/callback', kind: 'oauth' },
  { verb: 'post', path: '/credentials/match', kind: 'write' },
  { verb: 'post', path: '/credentials/rank', kind: 'write' },
  { verb: 'get', path: '/credentials', kind: 'read' },
  { verb: 'post', path: '/credentials', kind: 'write' },
  { verb: 'get', path: '/credentials/:id', kind: 'read' },
  { verb: 'put', path: '/credentials/:id', kind: 'write' },
  { verb: 'delete', path: '/credentials/:id', kind: 'write' },
  { verb: 'post', path: '/credentials/:id/validate', kind: 'write' },
  { verb: 'get', path: '/credential-sets', kind: 'read' },
  { verb: 'post', path: '/credential-sets', kind: 'write' },
  { verb: 'get', path: '/credential-sets/:id', kind: 'read' },
  { verb: 'put', path: '/credential-sets/:id', kind: 'write' },
  { verb: 'delete', path: '/credential-sets/:id', kind: 'write' },
  { verb: 'post', path: '/credential-sets/:id/select', kind: 'write' },
];

it('per-route wiring table covers every route registered on the credential router', () => {
  const registered = (unifiedCredentialRoutes.stack as { route?: { path: string; methods: Record<string, boolean> } }[])
    .flatMap(layer => (layer.route ? Object.keys(layer.route.methods).map(m => `${m.toUpperCase()} ${layer.route!.path}`) : []));
  expect(routeTable.map(r => `${r.verb.toUpperCase()} ${r.path}`).sort()).toEqual([...registered].sort());
});

it('every credential route returns 401 anonymously; a viewer owner gets 403 on every write route and still reads; none runs SQL when refused', async () => {
  const viewer = identities.viewer;
  viewer._role = 'operator';
  const credId: string = (await request(app).post('/api/v1/credentials').set(as('viewer')).send(credential('W-private'))).body.data.id;
  const setId: string = (await request(app).post('/api/v1/credential-sets').set(as('viewer'))
    .send({ name: 'W-set', credential_ids: [credId] })).body.data.id;
  viewer._role = 'viewer';
  const url = (path: string) => `/api/v1${path.replace('/credentials/:id', `/credentials/${credId}`).replace('/credential-sets/:id', `/credential-sets/${setId}`)}`;
  const call = (row: (typeof routeTable)[number], headers: Record<string, string>) => request(app)[row.verb](url(row.path)).set(headers).send({});
  try {
    for (const row of routeTable) {
      const label = `${row.verb.toUpperCase()} ${row.path}`;
      const beforeAnon = serial;
      const anon = await call(row, {});
      expect([label, anon.status, serial]).toEqual([label, 401, beforeAnon]);
      const before = serial;
      const asViewer = await call(row, as('viewer'));
      if (row.kind === 'write') {
        expect([label, asViewer.status, asViewer.body, serial]).toEqual([label, 403, expect.objectContaining({ _error: 'Forbidden', _message: "Permission 'write' required", code: 'PERMISSION_REQUIRED' }), before]);
      } else if (row.kind === 'oauth') {
        expect([label, asViewer.status, asViewer.body.message, serial]).toEqual([label, 403, 'Credential OAuth is unavailable', before]);
      } else {
        expect([label, asViewer.status]).toEqual([label, 200]);
      }
    }
    expect((await sql('SELECT count(*)::int AS n FROM credentials WHERE id = $1', [credId]))[0].n).toBe(1);
    expect((await sql('SELECT count(*)::int AS n FROM credential_sets WHERE id = $1', [setId]))[0].n).toBe(1);
  } finally {
    viewer._role = 'viewer';
    await sql('DELETE FROM credential_sets WHERE id = $1', [setId]);
    await sql('DELETE FROM credentials WHERE id = $1', [credId]);
  }
});

it('scopes credential sets and their member IDs to the verified owner/org', async () => {
  const newB = await request(app).post('/api/v1/credentials').set(as('b')).send(credential('B-set-private'));
  expect(newB.status).toBe(201);
  const foreignId: string = newB.body.data.id;
  const denied = await request(app).post('/api/v1/credential-sets').set(as('a'))
    .send({ name: 'foreign-member', credential_ids: [foreignId] });
  expect(denied.status).toBe(400);
  expect((await request(app).post('/api/v1/credential-sets').set(as('d'))
    .send({ name: 'same-org-foreign-member', credential_ids: [aId] })).body).toEqual(denied.body);
  const owned = await request(app).post('/api/v1/credential-sets').set(as('a'))
    .send({ name: 'A-set', credential_ids: [aId] });
  expect(owned.status).toBe(201);
  const setId: string = owned.body.data.id;
  expect((await request(app).get('/api/v1/credential-sets').set(as('d'))).body.data).toEqual([]);
  const orgLessSets = await request(app).get('/api/v1/credential-sets').set(as('none'));
  expect([orgLessSets.status, orgLessSets.body]).toEqual([403, orgRequired]);
  const orgLessSetCreate = await request(app).post('/api/v1/credential-sets').set(as('none'))
    .send({ name: 'orgless', credential_ids: [aId] });
  expect([orgLessSetCreate.status, orgLessSetCreate.body]).toEqual([403, orgRequired]);
  expect((await request(app).get('/api/v1/credential-sets').set(as('b'))).body.data).toEqual([]);
  const foreign = await request(app).get(`/api/v1/credential-sets/${setId}`).set(as('b'));
  const absent = await request(app).get(`/api/v1/credential-sets/${missing}`).set(as('b'));
  expect(foreign.status).toBe(404);
  expect(foreign.body).toEqual(absent.body);
  const sameOrgNonowner = await request(app).get(`/api/v1/credential-sets/${setId}`).set(as('d'));
  expect(sameOrgNonowner.body).toEqual(absent.body);
  const foreignSelect = await request(app).post(`/api/v1/credential-sets/${setId}/select`).set(as('b')).send({});
  const absentSelect = await request(app).post(`/api/v1/credential-sets/${missing}/select`).set(as('b')).send({});
  expect(foreignSelect.status).toBe(404);
  expect(foreignSelect.body).toEqual(absentSelect.body);
  expect((await request(app).post(`/api/v1/credential-sets/${setId}/select`).set(as('d')).send({})).body)
    .toEqual((await request(app).post(`/api/v1/credential-sets/${missing}/select`).set(as('d')).send({})).body);
  expect((await request(app).post(`/api/v1/credential-sets/${setId}/select`).set(as('none')).send({})).status).toBe(403);
  expect((await request(app).put(`/api/v1/credential-sets/${setId}`).set(as('b')).send({ name: 'poison' })).status).toBe(404);
  const foreignMemberWrite = await request(app).put(`/api/v1/credential-sets/${setId}`).set(as('b'))
    .send({ credential_ids: [foreignId] });
  const missingSetWrite = await request(app).put(`/api/v1/credential-sets/${missing}`).set(as('b'))
    .send({ credential_ids: [foreignId] });
  expect(foreignMemberWrite.body).toEqual(missingSetWrite.body);
  expect((await request(app).put(`/api/v1/credential-sets/${setId}`).set(as('a'))
    .send({ credential_ids: [foreignId] })).status).toBe(400);
  expect((await sql('SELECT credential_ids FROM credential_sets WHERE id = $1', [setId]))[0].credential_ids).toEqual([aId]);
  expect((await request(app).delete(`/api/v1/credential-sets/${setId}`).set(as('b'))).status).toBe(404);
  const selected = await request(app).post(`/api/v1/credential-sets/${setId}/select`).set(as('a')).send({});
  expect(selected.status).toBe(200);
  expect(selected.body.data[0].credentials).toBe('***REDACTED***');
  expect((await request(app).delete(`/api/v1/credential-sets/${setId}`).set(as('a'))).status).toBe(204);
  expect((await request(app).delete(`/api/v1/credentials/${foreignId}`).set(as('b'))).status).toBe(204);
});

// credential_set_summaries (021) counts every discovery_definitions row naming the set, whatever its organization. The
// set service recomputes usage_count over same-organization definitions only, so a foreign or org-less definition that
// names the set id neither inflates the count nor reveals that it exists. The delete refusal applies the same rule; a
// foreign-only reference is still refused by the fk_discovery_definitions_credential_set RESTRICT, count-free.
it('credential set list and detail usage_count count same-organization definitions only', async () => {
  const created = await request(app).post('/api/v1/credential-sets').set(as('a')).send({ name: 'A-counted-set', credential_ids: [aId] });
  expect(created.status).toBe(201);
  const setId: string = created.body.data.id;
  const counts = async () => {
    const listed = (await request(app).get('/api/v1/credential-sets').set(as('a'))).body.data.find((item: { id: string }) => item.id === setId);
    const detail = await request(app).get(`/api/v1/credential-sets/${setId}`).set(as('a'));
    expect(detail.status).toBe(200);
    return [listed.usage_count, detail.body.data.usage_count];
  };
  await sql(`INSERT INTO discovery_definitions (credential_set_id, created_by, organization_id) VALUES ($1, 'b', $2), ($1, 'b', $2), ($1, 'legacy', NULL)`, [setId, B]);
  expect(await counts()).toEqual([0, 0]);

  await sql(`INSERT INTO discovery_definitions (credential_set_id, created_by, organization_id) VALUES ($1, 'd', $2), ($1, 'a', $2)`, [setId, A]);
  expect(await counts()).toEqual([2, 2]);

  const del = () => request(app).delete(`/api/v1/credential-sets/${setId}`).set(as('a'));
  const countFree = { success: false, error: 'Conflict', message: 'Cannot delete credential set: it is currently in use' };
  // Same-org references: the refusal counts them, and only them; the list/detail usage_count agrees.
  const sameOrg = await del();
  expect([sameOrg.status, sameOrg.body]).toEqual([409, { success: false, error: 'Conflict', message: 'Cannot delete credential set: it is currently used by 2 discovery definition(s)' }]);

  // Foreign-only references (org B and NULL-org): count 0 everywhere, delete still refused by the FK, with no count.
  await sql('DELETE FROM discovery_definitions WHERE credential_set_id = $1 AND organization_id = $2', [setId, A]);
  expect(await counts()).toEqual([0, 0]);
  const foreignOnly = await del();
  expect([foreignOnly.status, foreignOnly.body]).toEqual([409, countFree]);
  expect((await sql('SELECT count(*)::int AS n FROM credential_sets WHERE id = $1', [setId]))[0].n).toBe(1);

  await sql('DELETE FROM discovery_definitions WHERE credential_set_id = $1', [setId]);
  expect((await del()).status).toBe(204);
});

it('enforces owner and organization in SQL even when the service is called directly', async () => {
  const service = new UnifiedCredentialService(pool as unknown as Pool);
  expect(await service.getById(aId, 'b', B)).toBeNull();
  expect(await service.getById(aId, 'viewer', A)).toBeNull();
  expect(await service.list('b', B)).toEqual({ data: [], total: 0 });
  await expect(service.update(aId, { credentials: { key: 'poison' } }, 'b', B, true)).rejects.toBeInstanceOf(Error);
  await expect(service.delete(aId, 'b', B, true)).rejects.toBeInstanceOf(Error);
  expect(await service.getById(aId, null as unknown as string, A)).toBeNull();
  expect(await service.getById(aId, 'a', null as unknown as string)).toBeNull();
  expect(await service.list(null as unknown as string, A)).toEqual({ data: [], total: 0 });
  const sets = new CredentialSetService(pool as unknown as Pool);
  expect(await sets.list(null as unknown as string, A)).toEqual([]);
  const owned = await service.getById(aId, 'a', A);
  expect(owned?.name).toBe('A-private');
  expect(owned?.credentials).toEqual({ key: 'only-A-private' });
});

it('HAP-774 C-6: discovery credentials resolve only in-org, protocol-matched and never decode on refusal', async () => {
  const seen: string[] = [];
  const crud = new CredentialCRUDService({ connect: async () => ({ query: async (text: string, params?: unknown[]) => { seen.push(text); return { rows: await sql(text, params) }; }, release: () => undefined }) } as unknown as Pool);
  const ssh = async (name: string, protocol: 'ssh_password' | 'ssh_key', owner: string, org: string) => (await crud.create({ name, protocol, scope: 'ssh', credentials: { username: 'root', password: `pw-${name}` } }, owner, org, false)).id;
  const [own, key, foreign, nullOrg] = [await ssh('A-ssh', 'ssh_password', 'a', A), await ssh('A-key', 'ssh_key', 'a', A), await ssh('B-ssh', 'ssh_password', 'b', B), '77777777-7777-4777-8777-777777777777'];
  await sql(`INSERT INTO credentials (id, name, protocol, scope, credentials, created_by) VALUES ($1, 'A-null', 'ssh_password', 'ssh', $2, 'a')`,
    [nullOrg, JSON.stringify(getEncryptionService().encrypt('{"password":"null-org"}'))]);
  const both = ['ssh_password', 'ssh_key'] as const;
  const decrypt = jest.spyOn(EncryptionService.prototype, 'decrypt');
  try {
    const refusals = await Promise.all([
      ...[foreign, nullOrg, missing, 'not-a-uuid', `${own}' OR '1'='1`, ''].map((id) => crud.resolveDiscoveryCredential(id, A, both)),
      crud.resolveDiscoveryCredential(own, null as unknown as string, both),
      crud.resolveDiscoveryCredential(key, A, ['ssh_password']),
      crud.resolveDiscoveryCredential(own, A, ['ssh_key']),
      crud.resolveDiscoveryCredential(aId, A, both),
      crud.resolveDiscoveryCredential(aId, A, ['api_key'] as never),
      ...[foreign, nullOrg, missing, 'not-a-uuid'].map((id) => crud.assertDiscoveryCredential(id, A, 'a', both)),
      crud.assertDiscoveryCredential(own, A, 'd', both),
      crud.assertDiscoveryCredential(own, A, null as unknown as string, both),
      crud.assertDiscoveryCredential(key, A, 'a', ['ssh_password']),
    ]);
    expect(refusals).toEqual(refusals.map(() => null));
    expect(decrypt).not.toHaveBeenCalled();
    seen.length = 0;
    expect(await crud.assertDiscoveryCredential(own, A, 'a', ['ssh_password'])).toBe(own);
    expect(await crud.assertDiscoveryCredential(own, A, undefined, both)).toBe(own);
    expect(seen).toEqual([expect.stringMatching(/^SELECT id FROM credentials WHERE /), expect.stringMatching(/^SELECT id FROM credentials WHERE /)]);
    expect(decrypt).not.toHaveBeenCalled();
    expect(await crud.resolveDiscoveryCredential(own, A, ['ssh_password'])).toEqual({ ok: true, protocol: 'ssh_password', credentials: { username: 'root', password: 'pw-A-ssh' } });
    expect(decrypt).toHaveBeenCalledTimes(1);
  } finally {
    decrypt.mockRestore();
  }
});

it('HAP-774 C-6: a decode failure is a fixed code and logs no id, payload or error text', async () => {
  const [bad, marker] = ['66666666-6666-4666-8666-666666666666', 'Zq7MarkerHAP774'];
  await sql(`INSERT INTO credentials (id, name, protocol, scope, credentials, created_by, organization_id) VALUES ($1, 'A-bad', 'ssh_password', 'ssh', $2, 'a', $3)`,
    [bad, JSON.stringify(getEncryptionService().encrypt(marker)), A]);
  const spies = (['error', 'warn', 'info', 'debug'] as const).map((level) => jest.spyOn(logger, level));
  try {
    expect(await new CredentialCRUDService(pool as unknown as Pool).resolveDiscoveryCredential(bad, A, ['ssh_password'])).toEqual({ ok: false, code: 'ERR_CREDENTIAL_DECODE' });
    const logged = inspect(spies.map((spy) => spy.mock.calls), { depth: 10 });
    expect(logged).toContain('ERR_CREDENTIAL_DECODE');
    for (const leak of [marker, bad, 'JSON']) expect(logged).not.toContain(leak);
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
});

const C4 = 'happylab-c4';
const bearer = (name: string, tags: string[]) => ({ name, protocol: 'bearer', scope: 'api', credentials: { token: `tok-${name}` }, tags });
const c4Refusal = { success: false, error: 'Forbidden', code: 'c4_principal_admin_required', message: 'Only organization admins may manage the happylab-c4 credential tag' };
const c4 = (org: string) => new CredentialCRUDService({ query: async (text: string, params?: unknown[]) => ({ rows: await sql(text, params) }) } as unknown as Pool).resolveC4Principal(org);
// HAP-1613: no test leaves a C4 principal behind, so each scenario starts with none in either org.
afterEach(() => sql('DELETE FROM credentials WHERE $1 = ANY(tags)', [C4]));

it('HAP-1613: a non-admin cannot create a happylab-c4 credential', async () => {
  const create = await request(app).post('/api/v1/credentials').set(as('a')).send(bearer('A-plant', ['ops', C4]));
  expect([create.status, create.body]).toEqual([403, c4Refusal]);
  expect(await sql('SELECT id FROM credentials WHERE $1 = ANY(tags)', [C4])).toEqual([]);
});

it('HAP-1613: a non-admin cannot add the happylab-c4 tag on update', async () => {
  const own = await request(app).post('/api/v1/credentials').set(as('a')).send(bearer('A-own', ['ops']));
  const add = await request(app).put(`/api/v1/credentials/${own.body.data.id}`).set(as('a')).send({ tags: ['ops', C4] });
  expect([add.status, add.body]).toEqual([403, c4Refusal]);
  expect(await c4(A)).toEqual({ code: 'c4_no_credential' });
});

it('HAP-1613: a non-admin owner cannot rotate, retag, rename or delete an existing happylab-c4 credential', async () => {
  const id = '55555555-5555-4555-8555-555555555555';
  await sql(`INSERT INTO credentials (id, name, protocol, scope, credentials, tags, created_by, organization_id) VALUES ($1, 'A-legacy-c4', 'bearer', 'api', $2, $3, 'd', $4)`,
    [id, JSON.stringify(getEncryptionService().encrypt('{"token":"legacy-c4-token"}')), [C4], A]);
  const before = await sql('SELECT * FROM credentials WHERE id = $1', [id]);
  for (const body of [{ tags: [] }, { tags: ['happylab-c5'] }, { credentials: { token: 'planted-token' } }, { name: 'renamed' }]) {
    const put = await request(app).put(`/api/v1/credentials/${id}`).set(as('d')).send(body);
    expect([put.status, put.body]).toEqual([403, c4Refusal]);
  }
  const del = await request(app).delete(`/api/v1/credentials/${id}`).set(as('d'));
  expect([del.status, del.body]).toEqual([403, c4Refusal]);
  const foreign = await request(app).put(`/api/v1/credentials/${id}`).set(as('a')).send({ tags: [] });
  expect(foreign.status).toBe(404);
  expect(foreign.body).toEqual((await request(app).put(`/api/v1/credentials/${missing}`).set(as('a')).send({ tags: [] })).body);
  expect(await sql('SELECT * FROM credentials WHERE id = $1', [id])).toEqual(before);
  expect(await c4(A)).toEqual({ token: 'legacy-c4-token' });
});

it('HAP-1613: other tags are unaffected for non-admins', async () => {
  const created = await request(app).post('/api/v1/credentials').set(as('a')).send(bearer('A-other-tags', ['happylab-c4-staging', 'ops']));
  expect(created.status).toBe(201);
  const put = await request(app).put(`/api/v1/credentials/${created.body.data.id}`).set(as('a'))
    .send({ tags: ['HAPPYLAB-C4', 'ops'], credentials: { token: 'tok-other' } });
  expect([put.status, put.body.data.tags]).toEqual([200, ['HAPPYLAB-C4', 'ops']]);
  expect(await c4(A)).toEqual({ code: 'c4_no_credential' });
});

it('HAP-1613: an org admin manages the happylab-c4 credential and the C4 sync resolves it in that org only', async () => {
  const created = await request(app).post('/api/v1/credentials').set(as('admin')).send(bearer('A-c4', [C4]));
  expect(created.status).toBe(201);
  const id: string = created.body.data.id;
  expect([await c4(A), await c4(B)]).toEqual([{ token: 'tok-A-c4' }, { code: 'c4_no_credential' }]);
  expect((await request(app).put(`/api/v1/credentials/${id}`).set(as('admin')).send({ tags: ['ops'] })).status).toBe(200);
  expect(await c4(A)).toEqual({ code: 'c4_no_credential' });
  expect((await request(app).put(`/api/v1/credentials/${id}`).set(as('admin')).send({ tags: [C4], credentials: { token: 'tok-rotated' } })).status).toBe(200);
  expect(await c4(A)).toEqual({ token: 'tok-rotated' });
  expect((await request(app).delete(`/api/v1/credentials/${id}`).set(as('admin'))).status).toBe(204);
  expect(await c4(A)).toEqual({ code: 'c4_no_credential' });
});

// Runtime counterpart of openapi/__tests__/forbidden-spec.test.ts: the real 403 bodies of every credential refusal (router, permission and
// the HAP-1613 C4 rule) must satisfy the 403 response the spec declares for that very operation. The OAuth routes are not in the spec.
describe('real 403 bodies against the openapi.yaml 403 of the same operation', () => {
  const noUserId = express();
  noUserId.use(express.json());
  noUserId.use('/api/v1', (req, _res, next) => {
    (req as unknown as { user: unknown }).user = { _id: '', _userId: '', _username: 'no-id', _role: 'operator', _enabled: true, _organizationId: A };
    next();
  });
  noUserId.use('/api/v1', unifiedCredentialRoutes);

  const specRows = routeTable.filter(row => row.kind !== 'oauth');
  const send = (target: express.Express, row: (typeof routeTable)[number], headers: Record<string, string>) =>
    request(target)[row.verb](`/api/v1${row.path.replace(':id', aId)}`).set(headers).send({});
  const specPath = (row: (typeof routeTable)[number]) => row.path.replace(':id', '{id}');
  const check = (row: (typeof routeTable)[number], body: unknown) =>
    violations(declaredResponse(specPath(row), row.verb, '403').schema!, body);

  it('router, permission and agent refusals on every credential and credential-set route', async () => {
    const seen = new Set<string>();
    for (const row of specRows) {
      const label = `${row.verb.toUpperCase()} ${row.path}`;
      const callers: Array<[string, express.Express, Record<string, string>]> = [
        ['no organization', app, as('none')],
        ['agent', app, as('agent')],
        ['no verified user id', noUserId, {}],
        ...(row.kind === 'write' ? [['viewer', app, as('viewer')] as [string, express.Express, Record<string, string>]] : []),
      ];
      for (const [caller, target, headers] of callers) {
        const response = await send(target, row, headers);
        expect({ label, caller, status: response.status, violations: check(row, response.body) }).toEqual({ label, caller, status: 403, violations: [] });
        seen.add(String(response.body.code ?? response.body.message));
      }
    }
    expect([...seen].sort()).toEqual(['Credential management requires a human user', 'ORGANIZATION_REQUIRED', 'PERMISSION_REQUIRED', 'Verified credential owner required']);
  });

  it('the happylab-c4 refusal on create, update and delete', async () => {
    const id = '55555555-5555-4555-8555-555555555556';
    await sql(`INSERT INTO credentials (id, name, protocol, scope, credentials, tags, created_by, organization_id) VALUES ($1, 'A-spec-c4', 'bearer', 'api', $2, $3, 'd', $4)`,
      [id, JSON.stringify(getEncryptionService().encrypt('{"token":"spec-c4-token"}')), [C4], A]);
    const own = await request(app).post('/api/v1/credentials').set(as('a')).send(bearer('A-spec-own', ['ops']));
    const refusals = [
      ['POST /credentials', { path: '/credentials', verb: 'post' }, await request(app).post('/api/v1/credentials').set(as('a')).send(bearer('A-spec-plant', [C4]))],
      ['PUT /credentials/{id}', { path: '/credentials/{id}', verb: 'put' }, await request(app).put(`/api/v1/credentials/${own.body.data.id}`).set(as('a')).send({ tags: [C4] })],
      ['DELETE /credentials/{id}', { path: '/credentials/{id}', verb: 'delete' }, await request(app).delete(`/api/v1/credentials/${id}`).set(as('d'))],
    ] as const;
    for (const [label, operation, response] of refusals) {
      expect({ label, status: response.status, body: response.body, violations: violations(declaredResponse(operation.path, operation.verb, '403').schema!, response.body) })
        .toEqual({ label, status: 403, body: c4Refusal, violations: [] });
    }
  });
});

// HAP-1448: the hive-c6 tag (the HIVE C6 receipts bearer principal) follows the same admin-only rule as happylab-c4.
const C6 = 'hive-c6';
const c6Refusal = { success: false, error: 'Forbidden', code: 'hive_c6_principal_admin_required', message: 'Only organization admins may manage the hive-c6 credential tag' };
const hivePool = { query: async (text: string, params?: unknown[]) => ({ rows: await sql(text, params) }) } as unknown as Pool;
const c6 = (org: string) => new CredentialCRUDService(hivePool).resolveHiveC6Principal(org);
afterEach(() => sql('DELETE FROM credentials WHERE $1 = ANY(tags)', [C6]));

it('HAP-1448: a non-admin cannot create or tag a hive-c6 credential, in the 403 body the spec declares', async () => {
  const create = await request(app).post('/api/v1/credentials').set(as('a')).send(bearer('A-c6-plant', ['ops', C6]));
  expect([create.status, create.body]).toEqual([403, c6Refusal]);
  expect(violations(declaredResponse('/credentials', 'post', '403').schema!, create.body)).toEqual([]);
  const own = await request(app).post('/api/v1/credentials').set(as('a')).send(bearer('A-c6-own', ['ops']));
  const add = await request(app).put(`/api/v1/credentials/${own.body.data.id}`).set(as('a')).send({ tags: ['ops', C6] });
  expect([add.status, add.body]).toEqual([403, c6Refusal]);
  expect(violations(declaredResponse('/credentials/{id}', 'put', '403').schema!, add.body)).toEqual([]);
  expect(await sql('SELECT id FROM credentials WHERE $1 = ANY(tags)', [C6])).toEqual([]);
  expect(await c6(A)).toEqual({ code: 'c6_no_credential' });
});

it('HAP-1448: a non-admin owner cannot rotate, retag, rename or delete an existing hive-c6 credential; the C4 refusal is unchanged', async () => {
  const id = '55555555-5555-4555-8555-555555555557';
  await sql(`INSERT INTO credentials (id, name, protocol, scope, credentials, tags, created_by, organization_id) VALUES ($1, 'A-legacy-c6', 'bearer', 'api', $2, $3, 'd', $4)`,
    [id, JSON.stringify(getEncryptionService().encrypt('{"token":"legacy-c6-token"}')), [C6], A]);
  const before = await sql('SELECT * FROM credentials WHERE id = $1', [id]);
  for (const body of [{ tags: [] }, { tags: ['other'] }, { credentials: { token: 'planted-token' } }, { name: 'renamed' }]) {
    const put = await request(app).put(`/api/v1/credentials/${id}`).set(as('d')).send(body);
    expect([put.status, put.body]).toEqual([403, c6Refusal]);
  }
  const del = await request(app).delete(`/api/v1/credentials/${id}`).set(as('d'));
  expect([del.status, del.body]).toEqual([403, c6Refusal]);
  expect(violations(declaredResponse('/credentials/{id}', 'delete', '403').schema!, del.body)).toEqual([]);
  expect(await sql('SELECT * FROM credentials WHERE id = $1', [id])).toEqual(before);
  expect(await c6(A)).toEqual({ token: 'legacy-c6-token' });
  // A credential carrying both tags is refused with the C4 body first, as before.
  const both = await request(app).post('/api/v1/credentials').set(as('a')).send(bearer('A-both', [C4, C6]));
  expect([both.status, both.body]).toEqual([403, c4Refusal]);
});

it('HAP-1448: the final DELETE refuses a hive-c6 tag added after the ownership check, for a non-admin', async () => {
  const id = '55555555-5555-4555-8555-555555555558';
  await sql(`INSERT INTO credentials (id, name, protocol, scope, credentials, tags, created_by, organization_id) VALUES ($1, 'A-race-c6', 'bearer', 'api', $2, $3, 'd', $4)`,
    [id, JSON.stringify(getEncryptionService().encrypt('{"token":"race-c6-token"}')), ['ops'], A]);
  // The tag arrives between the service's tag check (untagged row) and its DELETE.
  const racing = { connect: async () => ({ release: () => undefined, query: async (text: string, params?: unknown[]) => {
    if (text.trimStart().startsWith('DELETE FROM credentials')) await sql('UPDATE credentials SET tags = ARRAY[$2]::text[] WHERE id = $1', [id, C6]);
    return { rows: await sql(text, params) };
  } }) } as unknown as Pool;
  await expect(new CredentialCRUDService(racing).delete(id, 'd', A, false)).rejects.toMatchObject({ name: 'CredentialNotFoundError' });
  expect(await sql('SELECT tags FROM credentials WHERE id = $1', [id])).toEqual([{ tags: [C6] }]);
  // An admin's delete of a tagged row goes through.
  await new CredentialCRUDService(pool as unknown as Pool).delete(id, 'd', A, true);
  expect(await sql('SELECT id FROM credentials WHERE id = $1', [id])).toEqual([]);
});

it('HAP-1448: an org admin manages the hive-c6 credential; resolveHiveC6Principal returns that organization\'s token only, and fixed codes otherwise', async () => {
  const created = await request(app).post('/api/v1/credentials').set(as('admin')).send(bearer('A-c6', [C6]));
  expect(created.status).toBe(201);
  const id: string = created.body.data.id;
  expect([await c6(A), await c6(B)]).toEqual([{ token: 'tok-A-c6' }, { code: 'c6_no_credential' }]);
  expect(await new CredentialCRUDService(hivePool).listHiveC6PrincipalOrganizations()).toEqual([A]);
  // The C4 resolver does not see a hive-c6 row.
  expect(await c4(A)).toEqual({ code: 'c4_no_credential' });
  // A second tagged bearer credential in the organization is ambiguous, never picked arbitrarily.
  const second = await request(app).post('/api/v1/credentials').set(as('admin')).send(bearer('A-c6-second', [C6]));
  expect(second.status).toBe(201);
  expect(await c6(A)).toEqual({ code: 'c6_credential_ambiguous' });
  expect((await request(app).delete(`/api/v1/credentials/${second.body.data.id}`).set(as('admin'))).status).toBe(204);
  // A token that is not a plain header value is invalid; its text is not returned.
  expect((await request(app).put(`/api/v1/credentials/${id}`).set(as('admin')).send({ credentials: { token: 'two words' } })).status).toBe(200);
  expect(await c6(A)).toEqual({ code: 'c6_credential_invalid' });
  expect((await request(app).put(`/api/v1/credentials/${id}`).set(as('admin')).send({ tags: [C6], credentials: { token: 'tok-rotated' } })).status).toBe(200);
  expect(await c6(A)).toEqual({ token: 'tok-rotated' });
  expect((await request(app).delete(`/api/v1/credentials/${id}`).set(as('admin'))).status).toBe(204);
  expect(await c6(A)).toEqual({ code: 'c6_no_credential' });
});

// HAP-1354: the hivecell-c8 tag (the Hive Cell C8 cell inventory bearer principal) follows the same admin-only rule.
const C8 = 'hivecell-c8';
const c8Refusal = { success: false, error: 'Forbidden', code: 'hivecell_c8_principal_admin_required', message: 'Only organization admins may manage the hivecell-c8 credential tag' };
const c8 = (org: string) => new CredentialCRUDService(hivePool).resolveHiveCellC8Principal(org);
afterEach(() => sql('DELETE FROM credentials WHERE $1 = ANY(tags)', [C8]));

it('HAP-1354: a non-admin cannot create or tag a hivecell-c8 credential, in the 403 body the spec declares', async () => {
  const create = await request(app).post('/api/v1/credentials').set(as('a')).send(bearer('A-c8-plant', ['ops', C8]));
  expect([create.status, create.body]).toEqual([403, c8Refusal]);
  expect(violations(declaredResponse('/credentials', 'post', '403').schema!, create.body)).toEqual([]);
  const own = await request(app).post('/api/v1/credentials').set(as('a')).send(bearer('A-c8-own', ['ops']));
  const add = await request(app).put(`/api/v1/credentials/${own.body.data.id}`).set(as('a')).send({ tags: ['ops', C8] });
  expect([add.status, add.body]).toEqual([403, c8Refusal]);
  expect(violations(declaredResponse('/credentials/{id}', 'put', '403').schema!, add.body)).toEqual([]);
  expect(await sql('SELECT id FROM credentials WHERE $1 = ANY(tags)', [C8])).toEqual([]);
  expect(await c8(A)).toEqual({ code: 'c8_no_credential' });
});

it('HAP-1354: a non-admin owner cannot rotate, retag, rename or delete an existing hivecell-c8 credential; the C4 and C6 refusals are unchanged', async () => {
  const id = '55555555-5555-4555-8555-555555555559';
  await sql(`INSERT INTO credentials (id, name, protocol, scope, credentials, tags, created_by, organization_id) VALUES ($1, 'A-legacy-c8', 'bearer', 'api', $2, $3, 'd', $4)`,
    [id, JSON.stringify(getEncryptionService().encrypt('{"token":"legacy-c8-token"}')), [C8], A]);
  const before = await sql('SELECT * FROM credentials WHERE id = $1', [id]);
  for (const body of [{ tags: [] }, { tags: ['other'] }, { credentials: { token: 'planted-token' } }, { name: 'renamed' }]) {
    const put = await request(app).put(`/api/v1/credentials/${id}`).set(as('d')).send(body);
    expect([put.status, put.body]).toEqual([403, c8Refusal]);
  }
  const del = await request(app).delete(`/api/v1/credentials/${id}`).set(as('d'));
  expect([del.status, del.body]).toEqual([403, c8Refusal]);
  expect(violations(declaredResponse('/credentials/{id}', 'delete', '403').schema!, del.body)).toEqual([]);
  expect(await sql('SELECT * FROM credentials WHERE id = $1', [id])).toEqual(before);
  expect(await c8(A)).toEqual({ token: 'legacy-c8-token' });
  // A credential carrying several principal tags is refused with the earlier tag's body first (C4, then C6, then C8).
  const withC4 = await request(app).post('/api/v1/credentials').set(as('a')).send(bearer('A-c4-c8', [C8, C4]));
  expect([withC4.status, withC4.body]).toEqual([403, c4Refusal]);
  const withC6 = await request(app).post('/api/v1/credentials').set(as('a')).send(bearer('A-c6-c8', [C8, C6]));
  expect([withC6.status, withC6.body]).toEqual([403, c6Refusal]);
});

it('HAP-1354: the final DELETE refuses a hivecell-c8 tag added after the ownership check, for a non-admin', async () => {
  const id = '55555555-5555-4555-8555-55555555555a';
  await sql(`INSERT INTO credentials (id, name, protocol, scope, credentials, tags, created_by, organization_id) VALUES ($1, 'A-race-c8', 'bearer', 'api', $2, $3, 'd', $4)`,
    [id, JSON.stringify(getEncryptionService().encrypt('{"token":"race-c8-token"}')), ['ops'], A]);
  const racing = { connect: async () => ({ release: () => undefined, query: async (text: string, params?: unknown[]) => {
    if (text.trimStart().startsWith('DELETE FROM credentials')) await sql('UPDATE credentials SET tags = ARRAY[$2]::text[] WHERE id = $1', [id, C8]);
    return { rows: await sql(text, params) };
  } }) } as unknown as Pool;
  await expect(new CredentialCRUDService(racing).delete(id, 'd', A, false)).rejects.toMatchObject({ name: 'CredentialNotFoundError' });
  expect(await sql('SELECT tags FROM credentials WHERE id = $1', [id])).toEqual([{ tags: [C8] }]);
  await new CredentialCRUDService(pool as unknown as Pool).delete(id, 'd', A, true);
  expect(await sql('SELECT id FROM credentials WHERE id = $1', [id])).toEqual([]);
});

it('HAP-1354: an org admin manages the hivecell-c8 credential; resolveHiveCellC8Principal returns that organization\'s token only, and fixed codes otherwise', async () => {
  const created = await request(app).post('/api/v1/credentials').set(as('admin')).send(bearer('A-c8', [C8]));
  expect(created.status).toBe(201);
  const id: string = created.body.data.id;
  expect([await c8(A), await c8(B)]).toEqual([{ token: 'tok-A-c8' }, { code: 'c8_no_credential' }]);
  expect(await new CredentialCRUDService(hivePool).listHiveCellC8PrincipalOrganizations()).toEqual([A]);
  // The C4 and C6 resolvers do not see a hivecell-c8 row.
  expect([await c4(A), await c6(A)]).toEqual([{ code: 'c4_no_credential' }, { code: 'c6_no_credential' }]);
  expect(await new CredentialCRUDService(hivePool).listHiveC6PrincipalOrganizations()).toEqual([]);
  // A second tagged bearer credential in the organization is ambiguous, never picked arbitrarily.
  const second = await request(app).post('/api/v1/credentials').set(as('admin')).send(bearer('A-c8-second', [C8]));
  expect(second.status).toBe(201);
  expect(await c8(A)).toEqual({ code: 'c8_credential_ambiguous' });
  expect((await request(app).delete(`/api/v1/credentials/${second.body.data.id}`).set(as('admin'))).status).toBe(204);
  // A token that is not a plain header value is invalid; its text is not returned.
  expect((await request(app).put(`/api/v1/credentials/${id}`).set(as('admin')).send({ credentials: { token: 'two words' } })).status).toBe(200);
  expect(await c8(A)).toEqual({ code: 'c8_credential_invalid' });
  expect((await request(app).put(`/api/v1/credentials/${id}`).set(as('admin')).send({ tags: [C8], credentials: { token: 'tok-rotated' } })).status).toBe(200);
  expect(await c8(A)).toEqual({ token: 'tok-rotated' });
  // The reverse: the C8 resolver does not see a happylab-c4 or hive-c6 row.
  await sql('DELETE FROM credentials WHERE $1 = ANY(tags)', [C8]);
  const c4row = await request(app).post('/api/v1/credentials').set(as('admin')).send(bearer('A-c4-only', [C4]));
  const c6row = await request(app).post('/api/v1/credentials').set(as('admin')).send(bearer('A-c6-only', [C6]));
  expect([c4row.status, c6row.status]).toEqual([201, 201]);
  expect(await c8(A)).toEqual({ code: 'c8_no_credential' });
  expect(await new CredentialCRUDService(hivePool).listHiveCellC8PrincipalOrganizations()).toEqual([]);
  await sql('DELETE FROM credentials WHERE id = ANY($1::uuid[])', [[c4row.body.data.id, c6row.body.data.id]]);
});

// HAP-1447: the happyhive-c9 tag (the HappyHive C9 delivery-definition bearer principal) follows the same admin-only rule.
const C9 = 'happyhive-c9';
const c9Refusal = { success: false, error: 'Forbidden', code: 'happyhive_c9_principal_admin_required', message: 'Only organization admins may manage the happyhive-c9 credential tag' };
const c9 = (org: string) => new CredentialCRUDService(hivePool).resolveHappyHiveC9Principal(org);
afterEach(() => sql('DELETE FROM credentials WHERE $1 = ANY(tags)', [C9]));
const storedBearer = (id: string, name: string, token: string, tags: string[], org = A) => sql(
  `INSERT INTO credentials (id, name, protocol, scope, credentials, tags, created_by, organization_id) VALUES ($1, $2, 'bearer', 'api', $3, $4, 'd', $5)`,
  [id, name, JSON.stringify(getEncryptionService().encrypt(JSON.stringify({ token }))), tags, org]);

it('HAP-1447: a non-admin cannot create or tag a happyhive-c9 credential, in the 403 body the spec declares', async () => {
  const create = await request(app).post('/api/v1/credentials').set(as('a')).send(bearer('A-c9-plant', ['ops', C9]));
  expect([create.status, create.body]).toEqual([403, c9Refusal]);
  expect(violations(declaredResponse('/credentials', 'post', '403').schema!, create.body)).toEqual([]);
  const own = await request(app).post('/api/v1/credentials').set(as('a')).send(bearer('A-c9-own', ['ops']));
  const before = await sql('SELECT * FROM credentials WHERE id = $1', [own.body.data.id]);
  const add = await request(app).put(`/api/v1/credentials/${own.body.data.id}`).set(as('a')).send({ tags: ['ops', C9] });
  expect([add.status, add.body]).toEqual([403, c9Refusal]);
  expect(violations(declaredResponse('/credentials/{id}', 'put', '403').schema!, add.body)).toEqual([]);
  expect(await sql('SELECT * FROM credentials WHERE id = $1', [own.body.data.id])).toEqual(before);
  expect(await sql('SELECT id FROM credentials WHERE $1 = ANY(tags)', [C9])).toEqual([]);
});

it('HAP-1447: a non-admin owner cannot rotate, retag, rename or delete an existing happyhive-c9 credential; earlier tags still answer first', async () => {
  const id = '55555555-5555-4555-8555-55555555555b';
  await storedBearer(id, 'A-legacy-c9', 'legacy-c9-token', [C9]);
  const before = await sql('SELECT * FROM credentials WHERE id = $1', [id]);
  for (const body of [{ tags: [] }, { tags: ['other'] }, { credentials: { token: 'planted-token' } }, { name: 'renamed' }]) {
    const put = await request(app).put(`/api/v1/credentials/${id}`).set(as('d')).send(body);
    expect([put.status, put.body]).toEqual([403, c9Refusal]);
  }
  const del = await request(app).delete(`/api/v1/credentials/${id}`).set(as('d'));
  expect([del.status, del.body]).toEqual([403, c9Refusal]);
  expect(violations(declaredResponse('/credentials/{id}', 'delete', '403').schema!, del.body)).toEqual([]);
  expect(await sql('SELECT * FROM credentials WHERE id = $1', [id])).toEqual(before);
  expect(await c9(A)).toEqual({ token: 'legacy-c9-token' });
  // happyhive-c9 is last: a credential carrying an earlier principal tag too is refused with that tag's body.
  for (const [tag, refusal] of [[C4, c4Refusal], [C6, c6Refusal], [C8, c8Refusal]] as const) {
    const both = await request(app).post('/api/v1/credentials').set(as('a')).send(bearer(`A-${tag}-c9`, [C9, tag]));
    expect([both.status, both.body]).toEqual([403, refusal]);
  }
});

it('HAP-1447: the final DELETE refuses a happyhive-c9 tag added after the ownership check, for a non-admin', async () => {
  const id = '55555555-5555-4555-8555-55555555555c';
  await storedBearer(id, 'A-race-c9', 'race-c9-token', ['ops']);
  const racing = { connect: async () => ({ release: () => undefined, query: async (text: string, params?: unknown[]) => {
    if (text.trimStart().startsWith('DELETE FROM credentials')) await sql('UPDATE credentials SET tags = ARRAY[$2]::text[] WHERE id = $1', [id, C9]);
    return { rows: await sql(text, params) };
  } }) } as unknown as Pool;
  await expect(new CredentialCRUDService(racing).delete(id, 'd', A, false)).rejects.toMatchObject({ name: 'CredentialNotFoundError' });
  expect(await sql('SELECT tags FROM credentials WHERE id = $1', [id])).toEqual([{ tags: [C9] }]);
  await new CredentialCRUDService(pool as unknown as Pool).delete(id, 'd', A, true);
  expect(await sql('SELECT id FROM credentials WHERE id = $1', [id])).toEqual([]);
});

it('HAP-1447: an org admin manages the happyhive-c9 credential; resolveHappyHiveC9Principal returns that organization\'s token only, and fixed codes otherwise', async () => {
  const created = await request(app).post('/api/v1/credentials').set(as('admin')).send(bearer('A-c9', [C9]));
  expect(created.status).toBe(201);
  const id: string = created.body.data.id;
  expect([await c9(A), await c9(B)]).toEqual([{ token: 'tok-A-c9' }, { code: 'c9_no_credential' }]);
  expect(await new CredentialCRUDService(hivePool).listHappyHiveC9PrincipalOrganizations()).toEqual([A]);
  // Only a bearer credential is the principal: another protocol carrying the tag is neither a second one nor an organization's only one.
  // A row without an organization, or a bearer credential without the tag, is not one either.
  for (const [rowId, protocol, tags, org] of [['55555555-5555-4555-8555-555555555561', 'api_key', [C9], A],
    ['55555555-5555-4555-8555-555555555562', 'api_key', [C9], B], ['55555555-5555-4555-8555-555555555563', 'bearer', [C9], null],
    ['55555555-5555-4555-8555-555555555564', 'bearer', ['ops'], B]] as const) {
    await sql(`INSERT INTO credentials (id, name, protocol, scope, credentials, tags, created_by, organization_id)
      VALUES ($1, $2, $3, 'api', '{}', $4, 'd', $5)`, [rowId, `c9-other-${rowId}`, protocol, tags, org]);
  }
  expect([await c9(A), await c9(B)]).toEqual([{ token: 'tok-A-c9' }, { code: 'c9_no_credential' }]);
  expect(await new CredentialCRUDService(hivePool).listHappyHiveC9PrincipalOrganizations()).toEqual([A]);
  await sql('DELETE FROM credentials WHERE id = $1', ['55555555-5555-4555-8555-555555555564']);
  // The other principal resolvers do not see a happyhive-c9 row.
  expect([await c4(A), await c6(A), await c8(A)]).toEqual([{ code: 'c4_no_credential' }, { code: 'c6_no_credential' }, { code: 'c8_no_credential' }]);
  const second = await request(app).post('/api/v1/credentials').set(as('admin')).send(bearer('A-c9-second', [C9]));
  expect(second.status).toBe(201);
  expect(await c9(A)).toEqual({ code: 'c9_credential_ambiguous' });
  expect((await request(app).delete(`/api/v1/credentials/${second.body.data.id}`).set(as('admin'))).status).toBe(204);
  expect((await request(app).put(`/api/v1/credentials/${id}`).set(as('admin')).send({ credentials: { token: 'two words' } })).status).toBe(200);
  expect(await c9(A)).toEqual({ code: 'c9_credential_invalid' });
  expect((await request(app).put(`/api/v1/credentials/${id}`).set(as('admin')).send({ tags: [C9], credentials: { token: 'tok-rotated' } })).status).toBe(200);
  expect(await c9(A)).toEqual({ token: 'tok-rotated' });
  expect((await request(app).delete(`/api/v1/credentials/${id}`).set(as('admin'))).status).toBe(204);
  expect(await c9(A)).toEqual({ code: 'c9_no_credential' });
});

it('HAP-1447: the C9 token may be as long as a signed JWT, up to 8192 characters', async () => {
  await storedBearer('55555555-5555-4555-8555-55555555555d', 'A-long-c9', 't'.repeat(8192), [C9]);
  await storedBearer('55555555-5555-4555-8555-55555555555e', 'B-long-c9', 't'.repeat(8193), [C9], B);
  expect([await c9(A), await c9(B)]).toEqual([{ token: 't'.repeat(8192) }, { code: 'c9_credential_invalid' }]);
  // An organization id that is not a UUID reads nothing.
  expect(await c9('not-an-organization')).toEqual({ code: 'c9_no_credential' });
});

describe('HAP-3525: secret_ref SSH credentials', () => {
  const FIXED = 'Invalid secret reference';
  const ref = { provider: 'vault', path: 'tenants/a/discovery/linux-ro', field: 'password' };
  const body = (credentials: unknown, protocol = 'ssh_password') => ({ name: `ref-${Math.random().toString(36).slice(2)}`, protocol, scope: 'ssh', credentials });
  const stored = async (id: string) => (await sql('SELECT credentials::text AS c, updated_at, validation_status FROM credentials WHERE id = $1', [id]))[0];
  const decoded = async (id: string) => JSON.parse(getEncryptionService().decrypt(JSON.parse((await stored(id))!['c'] as string)));
  const plainRows = async () => (await sql('SELECT credentials::text AS c FROM credentials')).map((row) => row['c'] as string).join('\n');

  it('accepts a valid reference (201), returns and lists only ***REDACTED***, and stores the reference in the AES envelope', async () => {
    const created = await request(app).post('/api/v1/credentials').set(as('a')).send(body({ username: 'svc', port: 2222, secret_ref: ref }));
    expect(created.status).toBe(201);
    expect(created.body.data.credentials).toBe('***REDACTED***');
    const got = await request(app).get(`/api/v1/credentials/${created.body.data.id}`).set(as('a'));
    expect([got.status, got.body.data.credentials]).toEqual([200, '***REDACTED***']);
    expect(JSON.stringify([created.body, got.body])).not.toContain('tenants/a/discovery');
    expect(await decoded(created.body.data.id)).toEqual({ username: 'svc', port: 2222, secret_ref: ref });
    expect(await plainRows()).not.toContain('tenants/a/discovery');
  });

  it('refuses a stored secret beside the reference, a non-SSH protocol and an unsafe path with a fixed 400 and stores nothing', async () => {
    const before = await sql('SELECT count(*)::int AS n FROM credentials');
    const cases: Array<[string, unknown, string]> = [
      ['passphrase on ssh_key', { username: 'svc', secret_ref: { ...ref, field: 'private_key' }, passphrase: 'test-passphrase-1' }, 'ssh_key'],
      ['password on ssh_password', { username: 'svc', secret_ref: ref, password: 'test-password-1' }, 'ssh_password'],
      ['private_key on ssh_key', { username: 'svc', secret_ref: ref, private_key: 'fake-key-1' }, 'ssh_key'],
      ['api_key protocol', { username: 'svc', secret_ref: ref }, 'api_key'],
      ['.. path', { username: 'svc', secret_ref: { ...ref, path: 'tenants/a/../b/x' } }, 'ssh_password'],
      ['null reference', { username: 'svc', secret_ref: null }, 'ssh_password'],
      ['missing username', { secret_ref: ref }, 'ssh_password'],
    ];
    for (const [label, credentials, protocol] of cases) {
      const res = await request(app).post('/api/v1/credentials').set(as('a')).send(body(credentials, protocol));
      expect([label, res.status, JSON.stringify(res.body).includes(FIXED)]).toEqual([label, 400, true]);
      expect(JSON.stringify(res.body)).not.toMatch(/test-passphrase-1|test-password-1|fake-key-1|\.\.\/b/);
    }
    expect(await sql('SELECT count(*)::int AS n FROM credentials')).toEqual(before);
  });

  it('refuses a malformed reference on update (400, row unchanged) and replaces a password credential with a valid reference', async () => {
    const key = await request(app).post('/api/v1/credentials').set(as('a')).send(body({ username: 'svc', private_key: 'fake-key-2' }, 'ssh_key'));
    const pw = await request(app).post('/api/v1/credentials').set(as('a')).send(body({ username: 'svc', password: 'test-password-2' }));
    const [keyId, pwId] = [key.body.data.id as string, pw.body.data.id as string];
    const before = await stored(keyId);
    const bad = await request(app).put(`/api/v1/credentials/${keyId}`).set(as('a')).send({ credentials: { username: 'svc', secret_ref: { ...ref, field: 'private_key' }, passphrase: 'test-passphrase-2' } });
    expect([bad.status, JSON.stringify(bad.body).includes(FIXED), JSON.stringify(bad.body).includes('test-passphrase-2')]).toEqual([400, true, false]);
    expect(await stored(keyId)).toEqual(before);
    const ok = await request(app).put(`/api/v1/credentials/${pwId}`).set(as('a')).send({ credentials: { username: 'svc', secret_ref: ref } });
    expect([ok.status, ok.body.data.credentials]).toEqual([200, '***REDACTED***']);
    expect(await decoded(pwId)).toEqual({ username: 'svc', secret_ref: ref }); // the stored password is gone
  });

  it('answers 404 for a missing or another organization\'s id whatever the body holds, never 400', async () => {
    const foreign = await request(app).post('/api/v1/credentials').set(as('b')).send(body({ username: 'svc', password: 'test-password-3' }));
    const foreignId = foreign.body.data.id as string;
    const before = await stored(foreignId);
    for (const credentials of [{ username: 'svc', secret_ref: ref, passphrase: 'test-passphrase-3' }, { username: 'svc', secret_ref: ref }, { username: 'svc', password: 'x' }]) {
      const [onMissing, onForeign] = [
        await request(app).put(`/api/v1/credentials/${missing}`).set(as('a')).send({ credentials }),
        await request(app).put(`/api/v1/credentials/${foreignId}`).set(as('a')).send({ credentials }),
      ];
      expect([onMissing.status, onForeign.status]).toEqual([404, 404]);
      expect(onForeign.body).toEqual(onMissing.body);
    }
    expect(await stored(foreignId)).toEqual(before);
  });

  it('resolveDiscoveryCredential never returns a reference as a secret', async () => {
    const created = await request(app).post('/api/v1/credentials').set(as('a')).send(body({ username: 'svc', secret_ref: ref }));
    const crud = new CredentialCRUDService(pool as unknown as Pool);
    expect(await crud.resolveDiscoveryCredential(created.body.data.id, A, ['ssh_password', 'ssh_key'])).toEqual({ ok: false, code: 'ERR_CREDENTIAL_SECRET_REF' });
  });
});
