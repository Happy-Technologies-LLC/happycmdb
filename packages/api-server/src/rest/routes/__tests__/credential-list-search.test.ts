// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
/** HAP-4187: the credential list's paging, search, category and total through real routes/controllers/SQL on embedded PostgreSQL. */
import { fork } from 'child_process';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import express from 'express';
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
const identities: Record<string, { _id: string; _username: string; _role: 'operator'; _enabled: boolean; _organizationId: string }> = {
  a: { _id: 'a', _username: 'alice', _role: 'operator', _enabled: true, _organizationId: A },
  b: { _id: 'b', _username: 'bob', _role: 'operator', _enabled: true, _organizationId: B },
  d: { _id: 'd', _username: 'dana', _role: 'operator', _enabled: true, _organizationId: A },
};
jest.mock('../../../auth/neo4j-auth.repository', () => ({
  Neo4jAuthRepository: jest.fn(() => ({ findUserById: async (id: string) => identities[id] ?? null })),
}));
import { loadConfig } from '@cmdb/common';
import { JWTService } from '../../../auth/jwt.service';
import { getAuthMiddleware } from '../../../auth/auth-bootstrap';
import { unifiedCredentialRoutes } from '../unified-credential.routes';
const migrations = join(__dirname, '../../../../../database/src/postgres/migrations');
const app = express();
app.use(express.json());
app.use('/api/v1', getAuthMiddleware().authenticate());
app.use('/api/v1', unifiedCredentialRoutes);
const jwt = new JWTService(loadConfig().auth.jwt);
const as = (id: string) => ({ Authorization: `Bearer ${jwt.generateAccessToken(id, identities[id]._username, identities[id]._role, identities[id]._organizationId, 0, Math.floor(Date.now() / 1000))}` });

interface Seed {
  name: string;
  description?: string;
  protocol?: string;
  owner?: string;
  org?: string;
}
/** A list row needs no decodable secret; rows that are read back are created through the API instead. */
const seed = async ({ name, description, protocol = 'api_key', owner = 'a', org = A }: Seed) => {
  await sql(
    `INSERT INTO credentials (name, description, protocol, scope, credentials, created_by, organization_id)
     VALUES ($1, $2, $3, 'api', '{}', $4, $5)`,
    [name, description ?? null, protocol, owner, org]
  );
};
const create = async (body: Record<string, unknown>) => {
  const created = await request(app).post('/api/v1/credentials').set(as('a')).send({ scope: 'api', ...body });
  expect(created.status).toBe(201);
  return created.body.data.id as string;
};
const list = (query: Record<string, string | number | string[]> = {}, user = 'a') =>
  request(app).get('/api/v1/credentials').query(query).set(as(user));
/** The matching names (sorted) and the reported total. */
const found = async (query: Record<string, string | number>, user = 'a') => {
  const response = await list(query, user);
  expect(response.status).toBe(200);
  return { names: (response.body.data as Array<{ name: string }>).map((row) => row.name).sort(), total: response.body.total as number };
};

beforeAll(async () => {
  const baseline = readFileSync(join(migrations, '001_complete_schema.sql'), 'utf8');
  const tables = ['credentials', 'credential_sets'].map((table) => {
    const block = baseline.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`));
    if (!block) throw new Error(`Missing ${table} DDL`);
    return block[0];
  });
  await sql(`${tables.join('\n')}
CREATE UNIQUE INDEX idx_credentials_unique_name ON credentials(name, created_by);
CREATE UNIQUE INDEX idx_credential_sets_unique_name ON credential_sets(name, created_by);
CREATE TABLE discovery_definitions (credential_id UUID REFERENCES credentials(id), credential_set_id UUID REFERENCES credential_sets(id), created_by VARCHAR(255), organization_id UUID);
CREATE TABLE connector_configurations (credential_id UUID REFERENCES credentials(id), created_by VARCHAR(255), organization_id UUID);`, [], 'exec');
  await sql(readFileSync(join(migrations, '021_credential_organization_scope.sql'), 'utf8'), [], 'exec');
}, 30000);
beforeEach(async () => {
  await sql('DELETE FROM credentials');
});
afterAll(() => host.kill());

it('pages 25 credentials by 10 into 10, 10 and 5 distinct rows, each page reporting total 25', async () => {
  for (let i = 0; i < 25; i++) await seed({ name: `cred-${i}` });
  // Equal creation times: the pages must still partition the rows.
  await sql(`UPDATE credentials SET created_at = '2026-01-01T00:00:00Z'`);
  const pages = [];
  for (const offset of [0, 10, 20]) pages.push(await list({ limit: 10, offset }));
  expect(pages.map((page) => [page.body.data.length, page.body.count, page.body.total])).toEqual([[10, 10, 25], [10, 10, 25], [5, 5, 25]]);
  const ids: string[] = pages.flatMap((page) => page.body.data.map((row: { id: string }) => row.id));
  expect(new Set(ids).size).toBe(25);
  // Equal creation times are ordered by id, so no page boundary depends on the query plan.
  expect(ids).toEqual([...ids].sort());
  const beyond = await list({ limit: 10, offset: 30 });
  expect([beyond.body.data, beyond.body.total]).toEqual([[], 25]);
});

it('search matches the name or description in any case and takes percent, underscore and backslash literally', async () => {
  await seed({ name: 'Prod-Alpha' });
  await seed({ name: 'beta', description: 'used by PRODUCTION hosts' });
  await seed({ name: 'gamma', description: 'staging' });
  await seed({ name: 'rate 100% limit' });
  await seed({ name: 'snake_case' });
  await seed({ name: 'domain\\user' });
  expect(await found({ search: 'prod' })).toEqual({ names: ['Prod-Alpha', 'beta'], total: 2 });
  expect(await found({ search: '  prod  ' })).toEqual({ names: ['Prod-Alpha', 'beta'], total: 2 });
  expect(await found({ search: '%' })).toEqual({ names: ['rate 100% limit'], total: 1 });
  expect(await found({ search: '_' })).toEqual({ names: ['snake_case'], total: 1 });
  expect(await found({ search: '\\' })).toEqual({ names: ['domain\\user'], total: 1 });
  expect(await found({ search: 'no-such-credential' })).toEqual({ names: [], total: 0 });
  expect(await found({ search: "' OR '1'='1" })).toEqual({ names: [], total: 0 });
  expect((await found({ search: '   ' })).total).toBe(6);
  expect(await found({ search: 'prod', limit: 1, offset: 1 })).toEqual({ names: [expect.any(String)], total: 2 });
});

it('a search that is too long, holds a NUL or is repeated is refused', async () => {
  await seed({ name: 'x'.repeat(255) });
  expect((await found({ search: ` ${'x'.repeat(255)} ` })).total).toBe(1);
  for (const search of ['x'.repeat(256), 'a\u0000b', ['a', 'b']]) {
    expect((await list({ search })).status).toBe(400);
  }
});

it('neither the rows nor the total of any filter include another owner or organization', async () => {
  await seed({ name: 'shared-mine' });
  // The caller's own id under another organization, a colleague in the caller's organization, and another organization.
  await seed({ name: 'shared-own-id-other-org', org: B });
  await seed({ name: 'other-org-description', description: 'shared', org: B });
  await seed({ name: 'shared-colleague', owner: 'd' });
  await seed({ name: 'shared-foreign', owner: 'b', org: B });
  const mine = { names: ['shared-mine'], total: 1 };
  const queries: Array<Record<string, string | number>> = [{}, { search: 'shared' }, { category: 'connector' }, { protocol: 'api_key' }, { scope: 'api' }, { search: 'shared', category: 'connector', limit: 1 }];
  for (const query of queries) {
    expect(await found(query)).toEqual(mine);
  }
  expect(await found({ search: 'shared' }, 'b')).toEqual({ names: ['shared-foreign'], total: 1 });
  expect(await found({ created_by: 'b' })).toEqual({ names: [], total: 0 });
});

it('category filters by protocol group on the server and the total follows it', async () => {
  const discovery = ['aws_iam', 'azure_sp', 'gcp_sa', 'snmp_v2c', 'snmp_v3', 'ssh_key', 'ssh_password'];
  const connector = ['api_key', 'basic', 'bearer', 'oauth2'];
  for (const protocol of [...discovery, ...connector, 'certificate', 'kerberos', 'winrm']) await seed({ name: protocol, protocol });
  expect(await found({ category: 'discovery' })).toEqual({ names: discovery, total: 7 });
  expect(await found({ category: 'connector' })).toEqual({ names: connector, total: 4 });
  // The group is applied before paging, so a short page still counts the whole group.
  expect(await found({ category: 'connector', limit: 3 })).toEqual({ names: expect.any(Array), total: 4 });
  expect(await found({ category: 'connector', protocol: 'aws_iam' })).toEqual({ names: [], total: 0 });
  expect((await list({ category: 'other' })).status).toBe(400);
});

it('serves a limit of 1000 and refuses 1001', async () => {
  await sql(
    `INSERT INTO credentials (name, protocol, scope, credentials, created_by, organization_id)
     SELECT 'bulk-' || n, 'api_key', 'api', '{}', 'a', $1 FROM generate_series(1, 1001) AS n`,
    [A]
  );
  const most = await list({ limit: 1000 });
  expect([most.status, most.body.data.length, most.body.total]).toEqual([200, 1000, 1001]);
  expect((await list({ limit: 1001 })).status).toBe(400);
  expect((await list()).body.data).toHaveLength(100);
});

it('neither the list nor a read returns a stored credential field, the username included', async () => {
  const stored = { username: 'fake-user-hap4187', password: 'test-password-hap4187' };
  const id = await create({ name: 'ssh-login', protocol: 'ssh_password', scope: 'ssh', credentials: stored });
  const listed = await list();
  const read = await request(app).get(`/api/v1/credentials/${id}`).set(as('a'));
  expect(listed.body.data).toHaveLength(1);
  expect(listed.body.data[0]).not.toHaveProperty('credentials');
  expect(read.body.data.credentials).toBe('***REDACTED***');
  for (const value of Object.values(stored)) {
    expect(JSON.stringify([listed.body, read.body])).not.toContain(value);
    // Stored values are not searchable either.
    expect((await found({ search: value })).total).toBe(0);
  }
});

it('a PUT that carries scope leaves the stored scope unchanged', async () => {
  const id = await create({ name: 'scoped', protocol: 'api_key', credentials: { key: 'fake-key-0001' } });
  const put = await request(app).put(`/api/v1/credentials/${id}`).set(as('a')).send({ scope: 'universal', name: 'renamed' });
  expect(put.status).toBe(200);
  const read = await request(app).get(`/api/v1/credentials/${id}`).set(as('a'));
  expect([read.body.data.name, read.body.data.scope]).toEqual(['renamed', 'api']);
});

it('a changed affinity is returned by the next read and list', async () => {
  const id = await create({ name: 'affine', protocol: 'api_key', credentials: { key: 'fake-key-0002' }, affinity: { priority: 5 } });
  const affinity = { priority: 8, environments: ['production'], networks: ['10.0.0.0/8'] };
  expect((await request(app).put(`/api/v1/credentials/${id}`).set(as('a')).send({ affinity })).status).toBe(200);
  expect((await request(app).get(`/api/v1/credentials/${id}`).set(as('a'))).body.data.affinity).toEqual(affinity);
  expect((await list()).body.data[0].affinity).toEqual(affinity);
});
