// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3609: /api/v1/vault-binding through the real RestAPIServer, JWT middleware, router, controller and
 * VaultBindingService on embedded PostgreSQL (PGlite, migrations 060 and 063). Identities are test-only.
 */
import { fork } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { inspect } from 'util';
import request from 'supertest';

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
/** Every statement the application sent; `failure`, when set, is thrown instead of running one. */
const queries: string[] = [];
let failure: Error | null = null;
const pool = {
  query: async (text: string, params?: unknown[]) => {
    queries.push(text);
    if (failure) throw failure;
    return { rows: await sql(text, params) };
  },
};
jest.mock('@cmdb/database', () => ({
  ...require('../../../../../database/src/postgres/credential-services/vault-binding.service'),
  getPostgresClient: () => ({ pool }),
  getNeo4jClient: () => ({}),
  getAuditService: () => ({}),
  getUnifiedCredentialService: () => ({}),
  getCredentialSetService: () => ({}),
  getRedisClient: () => ({ getConnection: () => ({}) }),
}));
jest.mock('bcrypt', () => ({}));
// JobsController opens a BullMQ Redis connection at import; RateLimitMiddleware starts an interval and needs Redis.
jest.mock('../jobs.routes', () => ({ __esModule: true, default: jest.requireActual('express').Router() }));
jest.mock('../../../middleware/rate-limit.middleware', () => {
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  return { RateLimitMiddleware: function RateLimitMiddleware() { return new Proxy({}, { get: () => () => pass }); } };
});

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
type Role = 'admin' | 'operator' | 'viewer' | 'agent';
type Identity = { _id: string; _username: string; _role: Role; _enabled: boolean; _organizationId?: string };
const identity = (id: string, role: Role, org?: string): Identity =>
  ({ _id: id, _username: id, _role: role, _enabled: true, ...(org ? { _organizationId: org } : {}) });
const identities: Record<string, Identity> = Object.fromEntries([
  identity('admin-a', 'admin', ORG_A), identity('admin-b', 'admin', ORG_B), identity('operator-a', 'operator', ORG_A),
  identity('viewer-a', 'viewer', ORG_A), identity('agent-a', 'agent', ORG_A), identity('admin-no-org', 'admin'),
].map(user => [user._id, user]));
const API_KEY = randomBytes(32).toString('hex');
const API_KEYS: Record<string, unknown> = {
  [createHash('sha256').update(API_KEY).digest('hex')]: { _id: 'key-1', _userId: 'admin-a', _role: 'admin', _enabled: true },
};
jest.mock('../../../auth/neo4j-auth.repository', () => ({
  Neo4jAuthRepository: jest.fn(() => ({
    findUserById: async (id: string) => identities[id] ?? null,
    findApiKeyByKey: async (keyHash: string) => API_KEYS[keyHash] ?? null,
    updateApiKeyLastUsed: async () => undefined,
  })),
}));

import { getEncryptionService, loadConfig, logger } from '@cmdb/common';
import { declaredResponse, violations } from '../../../openapi/__tests__/spec-schema';
import { JWTService } from '../../../auth/jwt.service';
import { RestAPIServer } from '../../server';

const server = new RestAPIServer(0);
server.setupErrorHandling();
const app = server.getApp();
const URL_PATH = '/api/v1/vault-binding';
const jwt = new JWTService(loadConfig().auth.jwt);
const as = (id: string) => {
  const user = identities[id]!;
  return { Authorization: `Bearer ${jwt.generateAccessToken(id, user._username, user._role, user._organizationId, 0, Math.floor(Date.now() / 1000))}` };
};
const get = (who: string) => request(app).get(URL_PATH).set(as(who));
const put = (who: string, body: object | string) => request(app).put(URL_PATH).set(as(who)).send(body);
const del = (who: string) => request(app).delete(URL_PATH).set(as(who));

const SECRET_ID = 'test-secret-id-aaaa-1111';
const ROLE_ID = 'test-role-id-aaaa';
const binding = (over: Record<string, unknown> = {}) => ({
  address: 'https://vault.example.test:8200', kvMount: 'secret', roleId: ROLE_ID, secretId: SECRET_ID,
  pathPrefix: 'tenants/a', ...over });
const NOT_FOUND = { success: false, error: 'Not Found', message: 'Vault binding not found' };
const INVALID = { success: false, error: 'Bad Request', message: 'Invalid Vault binding' };
const FAILED = { success: false, error: 'Internal Server Error', message: 'Vault binding request failed' };
const rows = () => sql('SELECT organization_id, role_id, path_prefix, created_by, secret_id_enc::text AS enc FROM credential_vault_bindings ORDER BY organization_id');
const conforms = (method: string, status: string, body: unknown) =>
  expect(violations(declaredResponse('/vault-binding', method, status).schema!, body)).toEqual([]);

/** Every line any logger level received in the current test. */
let logged: unknown[][] = [];
beforeAll(async () => {
  const migrations = join(__dirname, '../../../../../database/src/postgres/migrations');
  for (const name of ['060_credential_vault_bindings.sql', '063_credential_vault_binding_delete.sql']) {
    await sql(readFileSync(join(migrations, name), 'utf8'), [], 'exec');
  }
}, 30000);
beforeEach(async () => {
  failure = null;
  await sql('DELETE FROM credential_vault_bindings');
  queries.length = 0;
  logged = [];
  for (const level of ['error', 'warn', 'info', 'debug'] as const) {
    jest.spyOn(logger, level).mockImplementation((...args: unknown[]) => { logged.push([level, ...args]); return logger; });
  }
});
afterAll(() => host.kill());

const changeLines = () => logged.filter(([, message]) => String(message).startsWith('Vault binding'));

it('an org admin creates, reads, replaces and deletes the binding; the secret_id is stored encrypted and never returned or logged', async () => {
  const none = await get('admin-a');
  expect([none.status, none.body]).toEqual([404, NOT_FOUND]);
  conforms('get', '404', none.body);

  const created = await put('admin-a', binding());
  expect(created.status).toBe(200);
  expect(created.body).toEqual({ success: true, data: {
    organizationId: ORG_A, address: 'https://vault.example.test:8200', kvMount: 'secret', approleMount: 'approle',
    roleId: ROLE_ID, pathPrefix: 'tenants/a', updatedAt: expect.any(String) } });
  conforms('put', '200', created.body);
  const read = await get('admin-a');
  expect([read.status, read.body]).toEqual([200, created.body]);
  conforms('get', '200', read.body);
  const [stored] = await rows();
  expect(stored).toMatchObject({ organization_id: ORG_A, created_by: 'admin-a' });
  expect(stored!['enc']).not.toContain(SECRET_ID);
  expect(getEncryptionService().decrypt(JSON.parse(stored!['enc'] as string))).toBe(SECRET_ID);

  const replaced = await put('admin-a', binding({ roleId: 'test-role-id-next', secretId: 'test-secret-id-bbbb-2', approleMount: 'approle-next' }));
  expect(replaced.status).toBe(200);
  expect(replaced.body.data).toMatchObject({ roleId: 'test-role-id-next', approleMount: 'approle-next' });
  expect(await rows()).toHaveLength(1);

  const deleted = await del('admin-a');
  expect([deleted.status, deleted.text]).toEqual([204, '']);
  expect(await rows()).toEqual([]);
  expect((await get('admin-a')).body).toEqual(NOT_FOUND);
  const again = await del('admin-a');
  expect([again.status, again.body]).toEqual([404, NOT_FOUND]);
  conforms('delete', '404', again.body);

  // One line per change (none for the 404 delete), naming the actor and the organization and nothing from the body.
  expect(changeLines()).toEqual([
    ['info', 'Vault binding saved', { actor: 'admin-a', organizationId: ORG_A }],
    ['info', 'Vault binding saved', { actor: 'admin-a', organizationId: ORG_A }],
    ['info', 'Vault binding deleted', { actor: 'admin-a', organizationId: ORG_A }],
  ]);
  const everything = inspect([logged, created.body, read.body, replaced.body], { depth: 10 });
  expect(everything).not.toContain('test-secret-id');
  expect(inspect(logged, { depth: 10 })).not.toMatch(/test-role-id|vault\.example\.test|tenants\/a/);
}, 30000);

it('the organization is the token\'s: another org cannot read, replace or delete the binding, and no request can name one', async () => {
  expect((await put('admin-a', binding())).status).toBe(200);
  const aBefore = await rows();

  expect((await get('admin-b')).body).toEqual(NOT_FOUND);
  expect((await request(app).get(`${URL_PATH}?organizationId=${ORG_A}`).set(as('admin-b'))).body).toEqual(NOT_FOUND);
  expect((await request(app).delete(`${URL_PATH}?organizationId=${ORG_A}`).set(as('admin-b'))).status).toBe(404);
  expect((await request(app).delete(`${URL_PATH}/${ORG_A}`).set(as('admin-b'))).status).toBe(404);
  expect(await rows()).toEqual(aBefore);

  for (const key of ['organizationId', 'organization_id']) {
    queries.length = 0;
    const named = await put('admin-b', binding({ [key]: ORG_A }));
    expect([named.status, named.body]).toEqual([400, INVALID]);
    expect(queries).toEqual([]);
  }
  expect(await rows()).toEqual(aBefore);

  const own = await put('admin-b', binding({ roleId: 'test-role-id-b', pathPrefix: 'tenants/b' }));
  expect(own.body.data.organizationId).toBe(ORG_B);
  expect((await rows())[0]).toEqual(aBefore[0]);
  expect((await del('admin-b')).status).toBe(204);
  expect(await rows()).toEqual(aBefore);
}, 30000);

it.each<[string, () => Record<string, string>, number, string | undefined]>([
  ['no credential', () => ({}), 401, undefined],
  ['an admin\'s API key', () => ({ 'X-API-Key': API_KEY }), 403, 'JWT_SESSION_REQUIRED'],
  ['an operator', () => as('operator-a'), 403, 'PERMISSION_REQUIRED'],
  ['a viewer', () => as('viewer-a'), 403, 'PERMISSION_REQUIRED'],
  ['an agent', () => as('agent-a'), 403, 'PERMISSION_REQUIRED'],
  ['an admin without an organization', () => as('admin-no-org'), 403, 'ORGANIZATION_REQUIRED'],
])('refuses %s on every method before any database query', async (_who, headers, status, code) => {
  expect((await put('admin-a', binding())).status).toBe(200);
  const before = await rows();
  queries.length = 0;
  for (const send of [
    request(app).get(URL_PATH),
    request(app).put(URL_PATH).send(binding({ roleId: 'test-role-id-intruder' })),
    request(app).delete(URL_PATH),
  ]) {
    const response = await send.set(headers());
    expect([response.status, response.body.code]).toEqual([status, code]);
  }
  expect(queries).toEqual([]);
  expect(await rows()).toEqual(before);
}, 30000);

it.each<[string, object | string]>([
  ['an empty body', {}],
  ['an array', [binding()]],
  ['an unknown key', binding({ tenant: 'x' })],
  ['no secretId (required on every write)', binding({ secretId: undefined })],
  ['no address', binding({ address: undefined })],
  ['no kvMount', binding({ kvMount: undefined })],
  ['no roleId', binding({ roleId: undefined })],
  ['no pathPrefix', binding({ pathPrefix: undefined })],
  ['a null approleMount', binding({ approleMount: null })],
  ['a non-string roleId', binding({ roleId: 7 })],
  ['a bad path prefix', binding({ pathPrefix: '../x' })],
  ['an http address', binding({ address: 'http://vault.example.test' })],
  ['a loopback address the service alone would accept', binding({ address: 'http://127.0.0.1:8200' })],
  ['a metadata address', binding({ address: 'https://169.254.169.254' })],
])('answers 400 to %s, repeating nothing from the request, and keeps the stored binding', async (_what, body) => {
  expect((await put('admin-a', binding({ secretId: 'test-secret-id-kept-9' }))).status).toBe(200);
  const before = await rows();
  logged = [];
  const refused = await put('admin-a', body);
  expect([refused.status, refused.body]).toEqual([400, INVALID]);
  conforms('put', '400', refused.body);
  expect(await rows()).toEqual(before);
  expect(changeLines()).toEqual([]);
  expect(inspect(logged, { depth: 10 })).not.toContain('test-secret-id');
}, 30000);

it('answers a body that is not JSON with the server-wide fixed 400, logging none of it', async () => {
  const refused = await request(app).put(URL_PATH).set(as('admin-a')).set('Content-Type', 'application/json')
    .send(`{"secretId":"${SECRET_ID}",`);
  expect([refused.status, refused.body]).toEqual([400, { _error: 'Bad Request', _message: 'Malformed request body' }]);
  expect(queries).toEqual([]);
  expect(inspect(logged, { depth: 10 })).not.toContain(SECRET_ID);
}, 30000);

it.each<[string, unknown, string]>([
  ['its SQLSTATE', '23514', '23514'],
  ['"unknown" when it has none', undefined, 'unknown'],
])('a database failure is a fixed 500 on every method and logs only %s', async (_what, code, expected) => {
  failure = Object.assign(new Error(`row ${SECRET_ID} violates a constraint`), { code, detail: `Failing row contains (${SECRET_ID})` });
  for (const [method, send] of [['put', () => put('admin-a', binding())], ['get', () => get('admin-a')], ['delete', () => del('admin-a')]] as const) {
    logged = [];
    const response = await send();
    expect([method, response.status, response.body]).toEqual([method, 500, FAILED]);
    conforms(method, '500', response.body);
    expect(logged.filter(([level]) => level !== 'info')).toEqual([['error', 'Vault binding request failed', { code: expected }]]);
    expect(inspect(logged, { depth: 10 })).not.toContain(SECRET_ID);
  }
}, 30000);
