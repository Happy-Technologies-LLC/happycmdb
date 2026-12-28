// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
/** Real REST router and freshly verified identity against isolated in-memory Postgres. */
import { fork } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { once } from 'events';
import { join } from 'path';
import express from 'express';
import request from 'supertest';
import type { ApolloServer } from '@apollo/server';
import { buildUpdateQuery } from '../../controllers/connector-config/validation';
import { PostgresClient } from '../../../../../database/src/postgres/client';

Object.assign(process.env, {
  JWT_SECRET: randomBytes(32).toString('hex'),
  NEO4J_URI: 'bolt://127.0.0.1:1', NEO4J_USERNAME: 'unused', NEO4J_PASSWORD: 'unused',
  POSTGRES_HOST: '127.0.0.1', POSTGRES_DB: 'unused', POSTGRES_USER: 'unused', POSTGRES_PASSWORD: 'unused',
  REDIS_HOST: '127.0.0.1', KAFKA_CLIENT_ID: 'unused', KAFKA_GROUP_ID: 'unused',
  CREDENTIAL_ENCRYPTION_KEY: 'test-connector-secrets-key-0123456789abcdef',
});

const host = fork(join(__dirname, 'fixtures/pglite-host.cjs'), [], { serialization: 'advanced' });
let nextId = 0;
const pending = new Map<number, { resolve: (rows: unknown[]) => void; reject: (error: Error) => void }>();
host.on('message', (reply: { id: number; rows: unknown[]; error?: string; code?: string; constraint?: string;
  table?: string; routine?: string; severity?: string; detail?: string; where?: string; parameters?: unknown[] }) => {
  const operation = pending.get(reply.id);
  if (!operation) throw new Error('Unexpected database reply');
  pending.delete(reply.id);
  if (!reply.error) operation.resolve(reply.rows);
  else operation.reject(Object.assign(new Error(reply.error), { code: reply.code, constraint: reply.constraint,
    table: reply.table, routine: reply.routine, severity: reply.severity,
    detail: reply.detail, where: reply.where, parameters: reply.parameters }));
});
function query(sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: rows => resolve({ rows }), reject });
    host.send({ id, op: 'query', sql, params });
  });
}
function exec(sql: string): Promise<void> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: () => resolve(), reject });
    host.send({ id, op: 'exec', sql });
  });
}
let dataQueries = 0;
let credentialLookups = 0;
const pool = {
  query: async (sql: string, params: unknown[] = []) => {
    dataQueries++;
    if (/\b(?:FROM|JOIN)\s+credentials\b/i.test(sql)) credentialLookups++;
    return query(sql, params);
  },
  connect: async () => ({ query, release: () => undefined }),
};
// Route SQL through the real shared PostgresClient logger; only the transport is PGlite.
const realPostgres: PostgresClient = Object.assign(Object.create(PostgresClient.prototype), { pool });
jest.mock('@cmdb/database', () => ({
  getPostgresClient: () => realPostgres, getNeo4jClient: () => ({}),
}));
jest.mock('bcrypt', () => ({}));
jest.mock('../../../middleware/audit.middleware', () => ({ auditMiddleware: (_req: unknown, _res: unknown, next: () => void) => next() }));

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const LEGACY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const RUN_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const RUN_NULL = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const RUN_A = '99999999-9999-4999-8999-999999999999';
const SECRET = 'nested-secret-marker-RCRED2';
type TestUser = { _id: string; _username: string; _role: 'admin' | 'operator' | 'viewer'; _enabled: boolean; _organizationId?: string; _platformAdmin?: boolean };
// Connector targets are checked at save (HAP-4189). Names resolve from this table, never from the network.
jest.mock('dns/promises', () => ({
  lookup: async (name: string) => [{ address: name === 'inside.example' ? '10.0.0.5' : '93.184.216.34', family: 4 }],
}));

const users: Record<string, TestUser> = {
  a: { _id: 'a', _username: 'alice', _role: 'operator', _enabled: true, _organizationId: ORG_A },
  viewer: { _id: 'viewer', _username: 'readonly', _role: 'viewer', _enabled: true, _organizationId: ORG_A },
  b: { _id: 'b', _username: 'bob', _role: 'operator', _enabled: true, _organizationId: ORG_B },
  internal: { _id: 'internal', _username: 'admin', _role: 'admin', _enabled: true, _organizationId: '00000000-0000-0000-0000-000000000000' },
  none: { _id: 'none', _username: 'none', _role: 'admin', _enabled: true },
  platform: { _id: 'platform', _username: 'operator', _role: 'viewer', _enabled: true, _platformAdmin: true },
  platformOwn: { _id: 'platformOwn', _username: 'platform-own', _role: 'viewer', _enabled: true, _organizationId: ORG_A, _platformAdmin: true },
  markerWriter: { _id: 'markerWriter', _username: 'marker-writer', _role: 'operator', _enabled: true, _organizationId: ORG_A, _platformAdmin: true },
};
const API_KEY_A = randomBytes(32).toString('hex');
const apiKeys: Record<string, { _id: string; _userId: string; _role: string; _enabled: boolean }> = {
  [createHash('sha256').update(API_KEY_A).digest('hex')]: {
    _id: 'api-key-a', _userId: 'a', _role: 'operator', _enabled: true,
  },
};
jest.mock('../../../auth/neo4j-auth.repository', () => ({
  Neo4jAuthRepository: jest.fn(() => ({
    findUserById: async (id: string) => users[id] ?? null,
    findApiKeyByKey: async (hash: string) => apiKeys[hash] ?? null,
    updateApiKeyLastUsed: async () => undefined,
  })),
}));
import {
  loadConfig, logger, mergeConnectionPatch, openConnection, resetEncryptionService, sealConnection, sealConnectionUpdate, type ConnectorQuery,
} from '@cmdb/common';
import { JWTService } from '../../../auth/jwt.service';
import { getAuthMiddleware } from '../../../auth/auth-bootstrap';
import { connectorConfigRoutes } from '../connector-config.routes';
import { connectorRoutes } from '../connector.routes';
import { requireConnectorScope } from '../../../auth/connector-scope';
import { connectorsRouter } from '../../../../../integration-hub/src/api/connectors.routes';
import { getConnectorRegistry } from '@cmdb/integration-framework';
import { getIntegrationManager } from '@cmdb/integration-framework/dist/core/integration-manager';
import type { BaseIntegrationConnector } from '../../../../../integration-framework/src/core/base-connector';
import { connectorResolvers } from '../../../graphql/resolvers/connector.resolvers';
import { ConnectorConfigurationFieldResolvers } from '../../../graphql/resolvers/connector-fields.resolvers';
import { createGraphQLServer } from '../../../graphql/server';
import type { GraphQLContext } from '../../../graphql/resolvers';

const jwt = new JWTService(loadConfig().auth.jwt);
const bearer = (id: string, forgedOrg?: string) => ({
  Authorization: `Bearer ${jwt.generateAccessToken(id, users[id]!._username, users[id]!._role, forgedOrg, 0, Math.floor(Date.now() / 1000))}`,
});
const apiKey = () => ({ [loadConfig().auth.apiKeys.headerName]: API_KEY_A });
const savedKey = apiKeys[createHash('sha256').update(API_KEY_A).digest('hex')]!;
const updateConfig = (headers: Record<string, string>, id: string) =>
  request(app).put(`${url}/${id}`).set(headers).send({ enabled: false });
const updateGraphQL = (headers: Record<string, string>, id: string) =>
  request(graphqlApp).post('/graphql').set(headers).send({
    query: 'mutation($id: ID!) { updateConnectorConfiguration(id: $id, input: { enabled: false }) { id } }',
    variables: { id },
  });
const updateHub = (headers: Record<string, string>, name: string) =>
  request(app).put(`/api/v1/hub/connectors/${name}`).set(headers).send({ enabled: false });
const graphqlApp = express();
let graphqlServer: ApolloServer<GraphQLContext>;
const app = express();
app.use(express.json());
app.use('/api/v1', getAuthMiddleware().authenticate());
app.use('/api/v1/connector-configs', connectorConfigRoutes);
app.use('/api/v1/connectors', connectorRoutes);
app.use('/api/v1/hub/connectors', requireConnectorScope, connectorsRouter);
const url = '/api/v1/connector-configs';
const migrationDir = join(__dirname, '../../../../../database/src/postgres/migrations');

beforeAll(async () => {
  const schema = readFileSync(join(migrationDir, '001_complete_schema.sql'), 'utf8');
  const tables = ['installed_connectors', 'connector_configurations', 'connector_run_history', 'connector_resource_metrics'];
  const ddl = tables.map(table => {
    const block = schema.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`));
    if (!block) throw new Error(`Missing ${table} schema`);
    return block[0];
  });
  await exec(`CREATE TABLE credentials (id UUID PRIMARY KEY); ${ddl.join('\n')}
    CREATE UNIQUE INDEX idx_connector_configs_name ON connector_configurations(name);`);
  await exec(readFileSync(join(migrationDir, '018_connector_organization_scope.sql'), 'utf8'));
  await exec(readFileSync(join(migrationDir, '022_connector_jsonb_merge.sql'), 'utf8'));
  await exec(readFileSync(join(migrationDir, '023_connector_json_result_budget.sql'), 'utf8'));
  await exec(readFileSync(join(migrationDir, '064_connector_connection_secrets.sql'), 'utf8'));
  ({ server: graphqlServer } = await createGraphQLServer(graphqlApp));
});
afterAll(async () => {
  await graphqlServer.stop();
  const exited = once(host, 'exit');
  host.kill();
  await exited;
});
beforeEach(async () => {
  await exec(`TRUNCATE connector_resource_metrics, connector_run_history, connector_configurations, installed_connectors RESTART IDENTITY CASCADE;
    INSERT INTO installed_connectors (connector_type, category, name, installed_version, install_path, metadata, resources)
      VALUES ('test', 'connector', 'Test', '1.0', '/unused', '{}', '["items"]');
    INSERT INTO connector_configurations(id,name,connector_type,connection,options,resource_configs,organization_id)
      VALUES ('${A}','alpha','test','{"auth":{"token":"${SECRET}"}}','{"nested":{"secret":"${SECRET}"}}','{"items":{"password":"${SECRET}"}}','${ORG_A}'),
             ('${B}','beta','test','{"client_secret":"${SECRET}"}','{}','{}','${ORG_B}'),
             ('${LEGACY}','legacy','test','{"password":"${SECRET}"}','{}','{}',NULL);
    INSERT INTO connector_run_history(id,config_id,connector_type,config_name,started_at,status,organization_id,errors,error_message)
      VALUES ('${RUN_A}','${A}','test','alpha',NOW(),'running','${ORG_A}','["${SECRET}"]','${SECRET}'),
             ('${RUN_B}','${B}','test','beta',NOW(),'running','${ORG_B}','["${SECRET}"]','${SECRET}'),
             ('${RUN_NULL}','${LEGACY}','test','legacy',NOW(),'running',NULL,'["${SECRET}"]','${SECRET}');`);
  dataQueries = 0;
  credentialLookups = 0;
  users.a!._role = 'operator';
  users.a!._enabled = true;
  users.a!._organizationId = ORG_A;
  users.b!._role = 'operator';
  users.b!._enabled = true;
  users.b!._organizationId = ORG_B;
  savedKey._role = 'operator';
  savedKey._enabled = true;
  apiKeys[createHash('sha256').update(API_KEY_A).digest('hex')] = savedKey;
});

/** Patching a secret field moves no secret; patching anything else needs the saved secrets again. */
const declareSecrets = (...names: string[]) => query(
  `UPDATE installed_connectors SET configuration_schema = $1::jsonb WHERE connector_type = 'test'`,
  [JSON.stringify(Object.fromEntries(names.map(name => [name, { type: 'string', sensitive: true }])))]);

/** The stored documents as they were saved: `connection` opened together with its encrypted part. */
async function documents(id: string): Promise<{ connection: any; options: unknown; resource_configs: unknown }> {
  const [row] = (await query(`SELECT connection, connection_secrets, options, resource_configs
    FROM connector_configurations WHERE id = $1`, [id])).rows as Array<Record<string, any>>;
  return { connection: openConnection(row!['connection'], row!['connection_secrets']),
    options: row!['options'], resource_configs: row!['resource_configs'] };
}

it('uses current enabled roles for signed JWTs and caps stored API keys across mounted REST, GraphQL and hub writes', async () => {
  const oldA = bearer('a', ORG_B);
  const currentB = bearer('b', ORG_A);
  expect((await updateConfig(oldA, A)).status).toBe(200);
  expect((await updateGraphQL(oldA, A)).body.errors).toBeUndefined();
  expect((await updateHub(apiKey(), 'alpha')).status).toBe(200);

  users.a!._role = 'viewer';
  const queriesBefore = dataQueries;
  expect((await updateConfig(oldA, A)).status).toBe(403);
  const deniedGraphQL = await updateGraphQL(oldA, A);
  expect(deniedGraphQL.body.errors[0].extensions.code).toBe('FORBIDDEN');
  expect((await updateHub(oldA, 'alpha')).status).toBe(403);
  expect((await updateConfig(apiKey(), A)).status).toBe(403);
  expect((await updateGraphQL(apiKey(), A)).body.errors[0].extensions.code).toBe('FORBIDDEN');
  expect((await updateHub(apiKey(), 'alpha')).status).toBe(403);
  expect(dataQueries).toBe(queriesBefore);

  const readA = await request(app).get(url).set(oldA);
  expect(readA.status).toBe(200);
  expect(readA.body.data.map((row: { id: string }) => row.id)).toEqual([A]);
  expect((await request(app).get(url).set(apiKey())).body.data.map((row: { id: string }) => row.id)).toEqual([A]);
  expect((await request(graphqlApp).post('/graphql').set(oldA)
    .send({ query: 'query($id: ID!) { connectorConfiguration(id: $id) { id } }', variables: { id: A } }))
    .body.data.connectorConfiguration.id).toBe(A);
  users.a!._organizationId = ORG_B;
  expect((await request(app).get(url).set(oldA)).body.data.map((row: { id: string }) => row.id)).toEqual([B]);
  expect((await request(app).get(url).set(apiKey())).body.data.map((row: { id: string }) => row.id)).toEqual([B]);
  users.a!._organizationId = ORG_A;
  expect((await updateConfig(currentB, B)).status).toBe(200);
  expect((await request(app).get(url).set(currentB)).body.data.map((row: { id: string }) => row.id)).toEqual([B]);
  expect((await query('SELECT id, enabled FROM connector_configurations ORDER BY id')).rows)
    .toEqual([{ id: A, enabled: false }, { id: B, enabled: false }, { id: LEGACY, enabled: true }]);
});

it('does not promote a lower-privilege key, follows a current role upgrade, and rejects disabled or missing identities', async () => {
  users.a!._role = 'viewer';
  const oldViewer = bearer('a');
  savedKey._role = 'viewer';
  users.a!._role = 'operator';
  expect((await updateConfig(oldViewer, A)).status).toBe(200);
  expect((await updateConfig({ ...oldViewer, ...apiKey() }, A)).status).toBe(200);
  expect((await updateConfig(apiKey(), A)).status).toBe(403);
  expect((await updateGraphQL(apiKey(), A)).body.errors[0].extensions.code).toBe('FORBIDDEN');
  expect((await updateHub(apiKey(), 'alpha')).status).toBe(403);
  expect((await request(app).get(url).set(apiKey())).status).toBe(200);
  savedKey._role = 'agent';
  users.a!._role = 'viewer';
  expect((await request(app).get(url).set(apiKey())).status).toBe(401);
  expect((await updateHub(apiKey(), 'alpha')).status).toBe(401);
  savedKey._role = 'viewer';
  users.a!._role = 'operator';
  users.a!._enabled = false;
  expect((await updateConfig(oldViewer, A)).status).toBe(401);
  expect((await updateConfig(apiKey(), A)).status).toBe(401);
  expect((await updateGraphQL(oldViewer, A)).status).toBe(401);
  const removedUser = users.a!;
  delete users.a;
  expect((await updateHub(oldViewer, 'alpha')).status).toBe(401);
  expect((await updateHub(apiKey(), 'alpha')).status).toBe(401);
  users.a = removedUser;
});

it('foreign config IDs and missing IDs return identical 404 without mutation across every route', async () => {
  const cases: Array<[string, string, unknown]> = [
    ['get', `/${B}`, undefined], ['put', `/${B}`, { name: 'hijack' }], ['delete', `/${B}`, undefined],
    ['post', `/${B}/test`, {}], ['post', `/${B}/run`, {}], ['post', `/${B}/enable`, {}],
    ['post', `/${B}/disable`, {}], ['get', `/${B}/resources`, undefined],
    ['put', `/${B}/resources`, { enabled_resources: ['items'] }],
    ['get', `/${B}/resources/items`, undefined], ['get', `/${B}/resources/items/metrics`, undefined],
    ['get', `/${B}/runs`, undefined], ['get', `/${B}/metrics`, undefined],
  ];
  for (const [method, suffix, body] of cases) {
    const invoke = (id: string) => request(app)[method as 'get'](`${url}${suffix.replace(B, id)}`).set(bearer('a')).send(body);
    const foreign = await invoke(B);
    const absent = await invoke('ffffffff-ffff-4fff-8fff-ffffffffffff');
    expect([foreign.status, foreign.body]).toEqual([absent.status, absent.body]);
    expect(foreign.status).toBe(404);
  }
  const configs = await query('SELECT name, enabled FROM connector_configurations WHERE id = $1', [B]);
  expect(configs.rows).toEqual([{ name: 'beta', enabled: true }]);
  const runs = await query('SELECT COUNT(*)::int AS count FROM connector_run_history');
  expect(runs.rows).toEqual([{ count: 3 }]);
  const foreignRun = await query('SELECT status FROM connector_run_history WHERE id = $1', [RUN_B]);
  expect(foreignRun.rows).toEqual([{ status: 'running' }]);
});

it('returns the same 404 for foreign and missing config filters on the global run list', async () => {
  const foreign = await request(app).get(`${url}/runs/all`).query({ config_id: B }).set(bearer('a'));
  const missing = await request(app).get(`${url}/runs/all`)
    .query({ config_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }).set(bearer('a'));
  expect([foreign.status, foreign.body]).toEqual([missing.status, missing.body]);
  expect(foreign.status).toBe(404);
  const own = await request(app).get(`${url}/runs/all`).query({ config_id: A }).set(bearer('a'));
  expect(own.status).toBe(200);
  expect(own.body.data.map((run: { id: string }) => run.id)).toEqual([RUN_A]);
});

it('denies explicitly selected NULL-org runs even when the identity carries a platform marker', async () => {
  const missing = await request(app).get(`${url}/runs/all`).query({ config_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' })
    .set(bearer('platformOwn'));
  const legacy = await request(app).get(`${url}/runs/all`).query({ config_id: LEGACY }).set(bearer('platformOwn'));
  expect([legacy.status, legacy.body]).toEqual([missing.status, missing.body]);
  expect(legacy.status).toBe(404);
  const defaultList = await request(app).get(`${url}/runs/all`).set(bearer('platformOwn'));
  expect(defaultList.body.data.map((run: { id: string }) => run.id)).toEqual([RUN_A]);
});

it('refuses every shared connector lifecycle operation for tenant and verified platform identities', async () => {
  const shared = '/api/v1/connectors';
  for (const identity of ['internal', 'a', 'platform', 'platformOwn']) {
    const calls = [
      request(app).post(`${shared}/install`).set(bearer(identity)).send({ connector_type: 'test', force: true }),
      request(app).put(`${shared}/test/update`).set(bearer(identity)).send({ force: true }),
      request(app).post(`${shared}/test/verify`).set(bearer(identity)).send({}),
      request(app).post(`${shared}/cache/refresh`).set(bearer(identity)).send({}),
      request(app).delete(`${shared}/test`).set(bearer(identity)),
    ];
    for (const call of calls) {
      const result = await call;
      expect([result.status, result.body]).toEqual([403, {
        success: false, error: 'Platform administrator access unavailable',
      }]);
    }
  }
  expect(dataQueries).toBe(0);
  expect((await query('SELECT connector_type, verified FROM installed_connectors')).rows)
    .toEqual([{ connector_type: 'test', verified: false }]);
});

it('keeps database exception text out of registry responses and logs', async () => {
  const log = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
  const failing = jest.spyOn(pool, 'query').mockRejectedValue(new Error(SECRET));
  try {
    for (const path of ['/registry', '/registry/test', '/registry/search?q=test', '/outdated']) {
      const result = await request(app).get(`/api/v1/connectors${path}`).set(bearer('a'));
      expect(result.status).toBe(500);
      expect(JSON.stringify(result.body)).not.toContain(SECRET);
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
  } finally {
    failing.mockRestore();
    log.mockRestore();
  }
});

it('scopes list/history and denies foreign/legacy runs while hiding nested secrets', async () => {
  const list = await request(app).get(url).set(bearer('a', ORG_B));
  expect(list.status).toBe(200);
  expect(list.body.data.map((c: { id: string }) => c.id)).toEqual([A]);
  const detail = await request(app).get(`${url}/${A}`).set(bearer('a'));
  expect(detail.status).toBe(200);
  const all = await request(app).get(`${url}/runs/all`).set(bearer('a'));
  expect(all.body.data.map((run: { id: string }) => run.id)).toEqual([RUN_A]);
  const ownRun = await request(app).get(`${url}/runs/${RUN_A}`).set(bearer('a'));
  const ownHistory = await request(app).get(`${url}/${A}/runs`).set(bearer('a'));
  const resources = await request(app).get(`${url}/${A}/resources`).set(bearer('a'));
  const resourceConfig = await request(app).get(`${url}/${A}/resources/items`).set(bearer('a'));
  const updated = await request(app).put(`${url}/${A}`).set(bearer('a')).send({
    resource_configs: { items: { api_key: SECRET } }, options: { nested: { token: SECRET } },
  });
  const resourceUpdate = await request(app).put(`${url}/${A}/resources`).set(bearer('a')).send({
    enabled_resources: ['items'], resource_configs: { items: { password: SECRET } },
  });
  expect(resources.status).toBe(200);
  expect(resourceConfig.status).toBe(200);
  expect(updated.status).toBe(200);
  expect(resourceUpdate.status).toBe(200);
  expect(JSON.stringify([list.body, detail.body, all.body, ownRun.body, ownHistory.body,
    resources.body, resourceConfig.body, updated.body, resourceUpdate.body])).not.toContain(SECRET);
  for (const id of [RUN_B, RUN_NULL]) {
    const denied = await request(app).get(`${url}/runs/${id}`).set(bearer('a'));
    const missing = await request(app).get(`${url}/runs/ffffffff-ffff-4fff-8fff-ffffffffffff`).set(bearer('a'));
    expect([denied.status, denied.body]).toEqual([missing.status, missing.body]);
    expect((await request(app).post(`${url}/runs/${id}/cancel`).set(bearer('a'))).status).toBe(404);
  }
});

it('allows the same name in separate organizations without foreign conflict disclosure', async () => {
  const body = { name: 'beta', connector_type: 'test', connection: { token: SECRET } };
  const created = await request(app).post(url).set(bearer('a')).send(body);
  expect(created.status).toBe(201);
  expect(created.body.data.organization_id).toBe(ORG_A);
  expect(JSON.stringify(created.body)).not.toContain(SECRET);
  const duplicate = await request(app).post(url).set(bearer('a')).send(body);
  expect(duplicate.status).toBe(409);
  const b = await query('SELECT name, organization_id FROM connector_configurations WHERE id = $1', [B]);
  expect(b.rows).toEqual([{ name: 'beta', organization_id: ORG_B }]);
});

it('does not log a caller-supplied secret-bearing configuration name', async () => {
  const logged = jest.spyOn(logger, 'info').mockImplementation(() => undefined);
  try {
    const created = await request(app).post(url).set(bearer('a')).send({
      name: SECRET, connector_type: 'test', connection: { token: SECRET },
    });
    expect(created.status).toBe(201);
    expect(JSON.stringify(logged.mock.calls)).not.toContain(SECRET);
  } finally {
    logged.mockRestore();
  }
});

it('does not echo nested write-only values in validation responses or warning logs', async () => {
  const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  try {
    const response = await request(app).post(url).set(bearer('a')).send({
      name: 'invalid', connector_type: 'test',
      connection: { nested: { token: SECRET } },
      organization_id: SECRET,
    });
    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).not.toContain(SECRET);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
  } finally {
    warn.mockRestore();
  }
});

it('denies NULL-org configuration and run details with the same 404 as missing, regardless of marker', async () => {
  for (const identity of ['internal', 'a', 'platformOwn']) {
    for (const [route, id] of [[url, LEGACY], [`${url}/runs`, RUN_NULL]]) {
      const denied = await request(app).get(`${route}/${id}`).set(bearer(identity));
      const missing = await request(app).get(`${route}/ffffffff-ffff-4fff-8fff-ffffffffffff`).set(bearer(identity));
      expect([denied.status, denied.body]).toEqual([missing.status, missing.body]);
      expect(denied.status).toBe(404);
      expect(JSON.stringify(denied.body)).not.toContain(SECRET);
    }
  }
});

it('treats NULL-org config mutations as missing across REST, hub and mounted GraphQL for marked writers', async () => {
  const missingId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  for (const method of ['put', 'delete'] as const) {
    const body = { enabled: false };
    const missing = await request(app)[method](`${url}/${missingId}`).set(bearer('markerWriter')).send(body);
    const legacy = await request(app)[method](`${url}/${LEGACY}`).set(bearer('markerWriter')).send(body);
    expect([legacy.status, legacy.body]).toEqual([missing.status, missing.body]);
    expect(legacy.status).toBe(404);
  }
  for (const action of ['test', 'run'] as const) {
    const missing = await request(app).post(`${url}/${missingId}/${action}`).set(bearer('markerWriter')).send({});
    const legacy = await request(app).post(`${url}/${LEGACY}/${action}`).set(bearer('markerWriter')).send({});
    expect([legacy.status, legacy.body]).toEqual([missing.status, missing.body]);
    expect(legacy.status).toBe(404);
  }
  const hub = '/api/v1/hub/connectors';
  for (const method of ['get', 'put', 'delete'] as const) {
    const missing = await request(app)[method](`${hub}/absent?legacy=true`).set(bearer('markerWriter')).send({ enabled: false });
    const legacy = await request(app)[method](`${hub}/legacy?legacy=true`).set(bearer('markerWriter')).send({ enabled: false });
    expect([legacy.status, legacy.body]).toEqual([missing.status, missing.body]);
    expect(legacy.status).toBe(404);
  }
  for (const action of ['test', 'run'] as const) {
    const missing = await request(app).post(`${hub}/absent/${action}?legacy=true`).set(bearer('markerWriter')).send({});
    const legacy = await request(app).post(`${hub}/legacy/${action}?legacy=true`).set(bearer('markerWriter')).send({});
    expect([legacy.status, legacy.body]).toEqual([missing.status, missing.body]);
    expect(legacy.status).toBe(404);
  }
  for (const document of [
    'query($id: ID!) { connectorConfiguration(id: $id) { id } }',
    'mutation($id: ID!) { updateConnectorConfiguration(id: $id, input: { enabled: false }) { id } }',
    'mutation($id: ID!) { deleteConnectorConfiguration(id: $id) { success } }',
    'mutation($id: ID!) { runConnector(id: $id) { id } }',
  ]) {
    const invoke = (id: string) => request(graphqlApp).post('/graphql').set(bearer('markerWriter'))
      .send({ query: document, variables: { id } });
    const missing = await invoke(missingId);
    const legacy = await invoke(LEGACY);
    expect(legacy.body).toEqual(missing.body);
    expect(legacy.body.errors[0].extensions.code).toBe('NOT_FOUND');
  }
  expect((await query('SELECT enabled FROM connector_configurations WHERE id = $1', [LEGACY])).rows)
    .toEqual([{ enabled: true }]);
  const viewer = await request(app).put(`${hub}/alpha`).set(bearer('platformOwn')).send({ enabled: false });
  expect(viewer.status).toBe(403);
  const own = await request(app).put(`${hub}/alpha`).set(bearer('markerWriter')).send({ enabled: false });
  expect(own.status).toBe(200);
  expect((await query('SELECT enabled FROM connector_configurations WHERE id = $1', [A])).rows)
    .toEqual([{ enabled: false }]);
});

it('rejects missing organization before any connector SQL and refuses mismatched run-parent org', async () => {
  const denied = await request(app).get(url).set(bearer('none', ORG_A));
  expect(denied.status).toBe(403);
  expect(dataQueries).toBe(0);
  await expect(query(`INSERT INTO connector_run_history(config_id,connector_type,config_name,started_at,status,organization_id)
    VALUES ($1,'test','alpha',NOW(),'queued',$2)`, [A, ORG_B])).rejects.toMatchObject({ code: '23514' });
  const created = await request(app).post(url).set(bearer('a')).send({ name: 'created', connector_type: 'test', connection: { nested: { token: SECRET } } });
  expect(created.status).toBe(201);
  expect(JSON.stringify(created.body)).not.toContain(SECRET);
  const run = await request(app).post(`${url}/${created.body.data.id}/run`).set(bearer('a')).send({});
  expect(run.status).toBe(202);
  expect(JSON.stringify(run.body)).not.toContain(SECRET);
  const stored = await query('SELECT organization_id FROM connector_run_history WHERE id = $1', [run.body.data.id]);
  expect(stored.rows).toEqual([{ organization_id: ORG_A }]);
});

it('requires connector write permission to test a connection without weakening owner scope', async () => {
  const registry = getConnectorRegistry();
  let attempts = 0;
  const create = jest.spyOn(registry, 'createConnector').mockImplementation(() => ({
    testConnection: async () => { attempts++; return { success: true }; },
    cleanup: async () => undefined,
  } as ReturnType<typeof registry.createConnector>));
  try {
    const viewer = await request(app).post(`${url}/${A}/test`).set(bearer('viewer')).send({});
    expect(viewer.status).toBe(403);
    expect(attempts).toBe(0);

    const writer = await request(app).post(`${url}/${A}/test`).set(bearer('a')).send({});
    expect(writer.status).toBe(200);
    expect(writer.body).toEqual({ success: true });
    expect(attempts).toBe(1);

    const foreign = await request(app).post(`${url}/${B}/test`).set(bearer('a')).send({});
    expect(foreign.status).toBe(404);
    expect(attempts).toBe(1);
  } finally {
    create.mockRestore();
  }
});

it('denies hub viewer tests before provider access and keeps foreign and NULL owners indistinguishable', async () => {
  const registry = getConnectorRegistry();
  let attempts = 0;
  const create = jest.spyOn(registry, 'createConnector').mockImplementation(() => ({
    testConnection: async () => { attempts++; return { success: true }; },
    cleanup: async () => undefined,
  } as BaseIntegrationConnector));
  const hub = '/api/v1/hub/connectors';
  try {
    const viewer = await request(app).post(`${hub}/alpha/test`).set(bearer('viewer')).send({});
    expect(viewer.status).toBe(403);
    expect(attempts).toBe(0);
    const missing = await request(app).post(`${hub}/absent/test`).set(bearer('a')).send({});
    for (const name of ['beta', 'legacy']) {
      const denied = await request(app).post(`${hub}/${name}/test`).set(bearer('a')).send({});
      expect([denied.status, denied.body]).toEqual([missing.status, missing.body]);
    }
    expect(attempts).toBe(0);
    const own = await request(app).post(`${hub}/alpha/test`).set(bearer('a')).send({});
    expect(own.body).toEqual({ result: { success: true } });
    expect(attempts).toBe(1);
  } finally {
    create.mockRestore();
  }
});

it('does not log request-supplied resource IDs when queuing an owned run', async () => {
  const log = jest.spyOn(logger, 'info').mockImplementation(() => undefined);
  try {
    const result = await request(app).post(`${url}/${A}/run`).set(bearer('a'))
      .send({ resource_id: SECRET });
    expect(result.status).toBe(202);
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
    expect((await query('SELECT resource_id FROM connector_run_history WHERE id = $1', [result.body.data.id])).rows)
      .toEqual([{ resource_id: SECRET }]);
  } finally {
    log.mockRestore();
  }
});

it('authenticates standalone hub tenant routing, duplicate legacy names and redacted responses', async () => {
  const hub = '/api/v1/hub/connectors';
  await query(`UPDATE connector_configurations SET name = 'alpha' WHERE id = $1`, [LEGACY]);
  const own = await request(app).get(`${hub}/alpha`).set(bearer('a'));
  const ownList = await request(app).get(hub).set(bearer('a'));
  const otherList = await request(app).get(hub).set(bearer('b'));
  const history = await request(app).get(`${hub}/alpha/runs`).set(bearer('a'));
  expect([own.status, ownList.status, otherList.status, history.status]).toEqual([200, 200, 200, 200]);
  expect(own.body.connector.id).toBe(A);
  expect(ownList.body.connectors.map((row: { id: string }) => row.id)).toEqual([A]);
  expect(otherList.body.connectors.map((row: { id: string }) => row.id)).toEqual([B]);
  expect(history.body.runs.map((row: { id: string }) => row.id)).toEqual([RUN_A]);
  expect(JSON.stringify([own.body, ownList.body, otherList.body, history.body])).not.toContain(SECRET);

  const missing = await request(app).get(`${hub}/absent`).set(bearer('a'));
  const foreign = await request(app).get(`${hub}/beta`).set(bearer('a'));
  expect([foreign.status, foreign.body]).toEqual([missing.status, missing.body]);
  for (const method of ['put', 'delete'] as const) {
    const denied = await request(app)[method](`${hub}/beta`).set(bearer('a')).send({ connection: { token: SECRET } });
    expect([denied.status, denied.body]).toEqual([missing.status, missing.body]);
  }
  const runDenied = await request(app).post(`${hub}/beta/run`).set(bearer('a')).send({});
  expect([runDenied.status, runDenied.body]).toEqual([missing.status, missing.body]);
  const unchanged = await query('SELECT name, connection FROM connector_configurations WHERE id = $1', [B]);
  expect(unchanged.rows).toEqual([{ name: 'beta', connection: { client_secret: SECRET } }]);

  const platformDefault = await request(app).get(`${hub}/alpha`).set(bearer('platformOwn'));
  const markerQuery = await request(app).get(`${hub}/alpha?legacy=true`).set(bearer('platformOwn'));
  expect(platformDefault.body.connector.id).toBe(A);
  expect(markerQuery.body.connector.id).toBe(A);
  const platformRestList = await request(app).get(url).set(bearer('platformOwn'));
  expect(platformRestList.body.data.map((row: { id: string }) => row.id)).toEqual([A]);
  const platformHubList = await request(app).get(hub).set(bearer('platformOwn'));
  const markerList = await request(app).get(`${hub}?legacy=true`).set(bearer('platformOwn'));
  expect(platformHubList.body.connectors.map((row: { id: string }) => row.id)).toEqual([A]);
  expect(markerList.body.connectors.map((row: { id: string }) => row.id)).toEqual([A]);
  expect((await request(app).get(`${hub}/alpha?legacy=true`).set(bearer('a'))).body.connector.id).toBe(A);
  expect((await request(app).get(`${hub}/alpha`).set(bearer('internal'))).status).toBe(404);
  expect((await request(app).get(`${hub}/alpha`).set(bearer('none', ORG_A))).status).toBe(403);
  expect((await request(app).put(`${hub}/alpha`).set(bearer('viewer')).send({ enabled: false })).status).toBe(403);
});

it('persists scheduled hub creation for immediate registration, restart, and scoped schedule toggles', async () => {
  const registry = getConnectorRegistry();
  const knownType = jest.spyOn(registry, 'hasConnectorType').mockReturnValue(true);
  const manager = getIntegrationManager();
  const schedules = Reflect.get(manager, 'schedules') as Map<string, { organizationId: string; expression: string }>;
  const hub = '/api/v1/hub/connectors/scheduled';
  let configId: string | undefined;
  try {
    const created = await request(app).post('/api/v1/hub/connectors').set(bearer('a'))
      .send({ name: 'scheduled', type: 'test', schedule: '* * * * *', connection: { token: SECRET } });
    expect(created.status).toBe(201);
    configId = created.body.connector.id;
    expect(created.body.connector.schedule_enabled).toBe(true);
    expect(JSON.stringify(created.body)).not.toContain(SECRET);
    expect((await query('SELECT organization_id, schedule_enabled, schedule FROM connector_configurations WHERE id = $1', [configId])).rows)
      .toEqual([{ organization_id: ORG_A, schedule_enabled: true, schedule: '* * * * *' }]);
    expect(schedules.get(configId!)).toMatchObject({ organizationId: ORG_A, expression: '* * * * *' });

    await manager.unregisterConnector(configId!);
    expect(schedules.has(configId!)).toBe(false);
    await manager.loadConnectors();
    expect(schedules.get(configId!)).toMatchObject({ organizationId: ORG_A, expression: '* * * * *' });

    const foreign = await request(app).put(hub).set(bearer('b')).send({ schedule_enabled: false });
    expect(foreign.status).toBe(404);
    const disabled = await request(app).put(hub).set(bearer('a')).send({ schedule_enabled: false });
    expect(disabled.status).toBe(200);
    expect(schedules.has(configId!)).toBe(false);
    const enabled = await request(app).put(hub).set(bearer('a')).send({ schedule_enabled: true });
    expect(enabled.status).toBe(200);
    expect(schedules.get(configId!)).toMatchObject({ organizationId: ORG_A, expression: '* * * * *' });
    expect((await query('SELECT schedule_enabled FROM connector_configurations WHERE id = $1', [configId])).rows)
      .toEqual([{ schedule_enabled: true }]);
  } finally {
    if (configId) await manager.unregisterConnector(configId);
    knownType.mockRestore();
  }
});

it('persists wizard-style REST POST schedules and reconciles only enabled tenant-owned connectors', async () => {
  const manager = getIntegrationManager();
  const schedules = Reflect.get(manager, 'schedules') as Map<string, { organizationId: string; expression: string }>;
  const createdIds: string[] = [];
  const cron = '15 10 * * *';
  try {
    for (const [name, enabled, scheduleEnabled] of [
      ['scheduled', true, true], ['schedule-off', true, false], ['inactive', false, true],
    ] as const) {
      const created = await request(app).post(url).set(bearer('a')).send({
        name, connector_type: 'test', connection: { token: SECRET },
        enabled, schedule: cron, schedule_enabled: scheduleEnabled,
      });
      expect(created.status).toBe(201);
      expect(JSON.stringify(created.body)).not.toContain(SECRET);
      createdIds.push(created.body.data.id);
      expect((await query('SELECT organization_id, enabled, schedule, schedule_enabled FROM connector_configurations WHERE id = $1',
        [created.body.data.id])).rows).toEqual([{
        organization_id: ORG_A, enabled, schedule: cron, schedule_enabled: scheduleEnabled,
      }]);
    }
    await manager.loadConnectors();
    expect(schedules.get(createdIds[0]!)).toMatchObject({ organizationId: ORG_A, expression: cron });
    expect(schedules.has(createdIds[1]!)).toBe(false);
    expect(schedules.has(createdIds[2]!)).toBe(false);
  } finally {
    for (const id of createdIds) await manager.unregisterConnector(id);
  }
});

it('atomically merges hub write-only connection and options without erasing omitted or empty-nested secrets', async () => {
  const hub = '/api/v1/hub/connectors/alpha';
  await query('UPDATE connector_configurations SET connection = $1, options = $2 WHERE id = $3', [
    JSON.stringify({ auth: { client_secret: SECRET, account: 'old' }, endpoint: 'original' }),
    JSON.stringify({ nested: { token: SECRET, region: 'old' } }), A,
  ]);
  await declareSecrets('auth');
  const first = await request(app).put(hub).set(bearer('a')).send({
    connection: { auth: { account: 'new' } }, options: { nested: { region: 'new' } },
  });
  const second = await request(app).put(hub).set(bearer('a')).send({ connection: {}, options: {} });
  const nestedEmpty = await request(app).put(hub).set(bearer('a')).send({
    connection: { auth: {} }, options: { nested: {} },
  });
  expect([first.status, second.status, nestedEmpty.status]).toEqual([200, 200, 200]);
  expect(JSON.stringify([first.body, second.body, nestedEmpty.body])).not.toContain(SECRET);
  expect(await documents(A)).toMatchObject({
    connection: { auth: { client_secret: SECRET, account: 'new' }, endpoint: 'original' },
    options: { nested: { token: SECRET, region: 'new' } },
  });
});

it('refuses stored credential references before connector tests or run history creation', async () => {
  const credential = '44444444-4444-4444-8444-444444444444';
  await query('INSERT INTO credentials(id) VALUES ($1)', [credential]);
  await query('UPDATE connector_configurations SET credential_id = $1, enabled = false WHERE id = $2', [credential, A]);
  const rest = await request(app).post(`${url}/${A}/run`).set(bearer('a')).send({});
  const test = await request(app).post(`${url}/${A}/test`).set(bearer('a')).send({});
  const hubRun = await request(app).post('/api/v1/hub/connectors/alpha/run').set(bearer('a')).send({});
  const hubTest = await request(app).post('/api/v1/hub/connectors/alpha/test').set(bearer('a')).send({});
  for (const response of [rest, test, hubRun, hubTest]) {
    expect(response.status).toBe(409);
    expect(JSON.stringify(response.body)).not.toContain(SECRET);
    expect(JSON.stringify(response.body)).not.toContain(credential);
  }
  expect(credentialLookups).toBe(0);
  const history = await query('SELECT COUNT(*)::int AS count FROM connector_run_history WHERE config_id = $1', [A]);
  expect(history.rows).toEqual([{ count: 1 }]);
});

it('keeps saved resource secrets when changing only enabled resources', async () => {
  const response = await request(app).put(`${url}/${A}/resources`).set(bearer('a'))
    .send({ enabled_resources: ['items'] });
  expect(response.status).toBe(200);
  expect(JSON.stringify(response.body)).not.toContain(SECRET);
  const saved = await query('SELECT resource_configs FROM connector_configurations WHERE id = $1', [A]);
  expect(saved.rows).toEqual([{ resource_configs: { items: { password: SECRET } } }]);
  const cleared = await request(app).put(`${url}/${A}/resources`).set(bearer('a'))
    .send({ enabled_resources: ['items'], resource_configs: {} });
  expect(cleared.status).toBe(200);
  expect((await query('SELECT resource_configs FROM connector_configurations WHERE id = $1', [A])).rows)
    .toEqual([{ resource_configs: {} }]);
});

it('atomically preserves nested write-only secrets on nonempty partial REST updates and replaces explicit keys', async () => {
  await declareSecrets('auth');
  const update = await request(app).put(`${url}/${A}`).set(bearer('a')).send({
    connection: { auth: { account: 'new' } },
    options: { nested: { retry: 3 } },
    resource_configs: { items: { batch_size: 20 } },
  });
  expect(update.status).toBe(200);
  const emptyEditor = await request(app).put(`${url}/${A}`).set(bearer('a'))
    .send({ connection: {}, options: {} });
  expect(emptyEditor.status).toBe(400);
  expect(JSON.stringify(update.body)).not.toContain(SECRET);
  const resources = await request(app).put(`${url}/${A}/resources`).set(bearer('a')).send({
    enabled_resources: ['items'], resource_configs: { items: { batch_size: 30 } },
  });
  expect(resources.status).toBe(200);
  expect(await documents(A)).toEqual({
    connection: { auth: { token: SECRET, account: 'new' } },
    options: { nested: { secret: SECRET, retry: 3 } },
    resource_configs: { items: { password: SECRET, batch_size: 30 } },
  });
  const replaced = await request(app).put(`${url}/${A}/resources`).set(bearer('a')).send({
    enabled_resources: ['items'], resource_configs: { items: { password: 'replacement' } },
  });
  expect(replaced.status).toBe(200);
  expect((await query('SELECT resource_configs FROM connector_configurations WHERE id = $1', [A])).rows)
    .toEqual([{ resource_configs: { items: { password: 'replacement', batch_size: 30 } } }]);
});

it('keeps stored secrets when REST and GraphQL send nested empty editors', async () => {
  const rest = await request(app).put(`${url}/${A}`).set(bearer('a')).send({
    connection: { auth: {} }, options: { nested: {} }, resource_configs: { items: {} },
  });
  expect(rest.status).toBe(200);
  const resources = await request(app).put(`${url}/${A}/resources`).set(bearer('a')).send({
    enabled_resources: ['items'], resource_configs: { items: {} },
  });
  expect(resources.status).toBe(200);
  const context = { user: {
    _userId: 'a', _username: 'alice', _role: 'operator', _type: 'access', _organizationId: ORG_A,
  } } as any;
  await connectorResolvers.Mutation.updateConnectorConfiguration(null, { id: A, input: {
    connection: { auth: {} }, options: { nested: {} }, resourceConfigs: { items: {} },
  } }, context);
  expect(await documents(A)).toEqual({
    connection: { auth: { token: SECRET } },
    options: { nested: { secret: SECRET } },
    resource_configs: { items: { password: SECRET } },
  });
});

it('keeps nested secrets on a nonempty partial GraphQL configuration update', async () => {
  await declareSecrets('auth');
  const context = { user: {
    _userId: 'a', _username: 'alice', _role: 'operator', _type: 'access', _organizationId: ORG_A,
  } } as any;
  const updated = await connectorResolvers.Mutation.updateConnectorConfiguration(
    null, { id: A, input: {
      connection: { auth: { account: 'graphql' } },
      options: { nested: { retry: 2 } },
      resourceConfigs: { items: { batch_size: 50 } },
    } }, context
  );
  expect(JSON.stringify(updated)).not.toContain(SECRET);
  expect(await documents(A)).toEqual({
    connection: { auth: { token: SECRET, account: 'graphql' } },
    options: { nested: { secret: SECRET, retry: 2 } },
    resource_configs: { items: { password: SECRET, batch_size: 50 } },
  });
});

it('atomically merges object patches over root and nested JSON null/scalars through each public write path', async () => {
  await query(`UPDATE connector_configurations SET connection = 'null'::jsonb,
    options = '{"nested":7}'::jsonb, resource_configs = '"scalar"'::jsonb WHERE id = $1`, [A]);
  await declareSecrets('auth');
  const rest = await request(app).put(`${url}/${A}`).set(bearer('a'))
    .send({ connection: { auth: { token: 'rest' } }, options: { nested: { retry: 2 } } });
  expect(rest.status).toBe(200);
  const hub = await request(app).put('/api/v1/hub/connectors/alpha').set(bearer('a'))
    .send({ connection: { auth: { region: 'hub' } } });
  expect(hub.status).toBe(200);
  const graphql = await request(graphqlApp).post('/graphql').set(bearer('a')).send({
    query: 'mutation($id: ID!, $input: UpdateConnectorConfigInput!) { updateConnectorConfiguration(id: $id, input: $input) { id } }',
    variables: { id: A, input: { resourceConfigs: { items: { batch_size: 4 } } } },
  });
  expect(graphql.body.errors).toBeUndefined();
  expect(await documents(A)).toEqual({ connection: { auth: { token: 'rest', region: 'hub' } },
    options: { nested: { retry: 2 } }, resource_configs: { items: { batch_size: 4 } } });
});

it('deploys the largest bundled Azure wizard mappings through REST and GraphQL create and update', async () => {
  const template = JSON.parse(readFileSync(join(__dirname, '../../../../../connectors/azure/connector.json'), 'utf8'));
  const resources = template.resources as Array<{ id: string; field_mappings: Record<string, string> }>;
  const mappings = Object.fromEntries(resources.map(resource => [resource.id,
    Object.entries(resource.field_mappings).map(([target, source], index) => ({
      id: `${resource.id}_mapping_${index}`, source_field: source, target_field: target,
      transformation: { type: 'direct' }, required: false,
    }))]));
  await query(`INSERT INTO installed_connectors (connector_type, category, name, installed_version, install_path, metadata, resources)
    VALUES ($1, 'connector', 'Azure', '2.0', '/unused', $2::jsonb, $3::jsonb)`,
  [template.type, JSON.stringify(template), JSON.stringify(resources)]);
  const body = {
    connector_type: template.type, connection: { tenant_id: 'test-tenant' },
    resource_configs: mappings, enabled_resources: resources.map(resource => resource.id),
  };
  const rest = await request(app).post(url).set(bearer('a')).send({ ...body, name: 'azure-rest' });
  expect(rest.status).toBe(201);
  expect((await request(app).put(`${url}/${rest.body.data.id}`).set(bearer('a'))
    .send({ resource_configs: mappings })).status).toBe(200);

  const create = await request(graphqlApp).post('/graphql').set(bearer('a')).send({
    query: 'mutation($input: CreateConnectorConfigInput!) { createConnectorConfiguration(input: $input) { id } }',
    variables: { input: { name: 'azure-graphql', connectorType: template.type,
      connection: body.connection, resourceConfigs: mappings, enabledResources: body.enabled_resources } },
  });
  expect(create.body.errors).toBeUndefined();
  const graphqlId = create.body.data.createConnectorConfiguration.id;
  const update = await request(graphqlApp).post('/graphql').set(bearer('a')).send({
    query: 'mutation($id: ID!, $input: UpdateConnectorConfigInput!) { updateConnectorConfiguration(id: $id, input: $input) { id } }',
    variables: { id: graphqlId, input: { resourceConfigs: mappings } },
  });
  expect(update.body.errors).toBeUndefined();
  expect((await query('SELECT organization_id, resource_configs FROM connector_configurations WHERE id = $1', [graphqlId])).rows)
    .toEqual([{ organization_id: ORG_A, resource_configs: mappings }]);
});

it('refuses cumulative stored JSON growth across REST, GraphQL, and hub without losing saved secrets', async () => {
  await declareSecrets(...Array.from({ length: 7 }, (_, index) => `chunk_${index}`), 'next_rest', 'next_hub', 'next_graphql_connection');
  for (let index = 0; index < 7; index++) {
    const result = await request(app).put(`${url}/${A}`).set(bearer('a'))
      .send({ connection: { [`chunk_${index}`]: 'x'.repeat(9000) } });
    expect(result.status).toBe(200);
  }
  const stored = () => query(`SELECT connection, connection_secrets, connection_secrets_bytes, connection_secrets_nodes
    FROM connector_configurations WHERE id = $1`, [A]).then(result => result.rows);
  const before = await stored();
  const rest = await request(app).put(`${url}/${A}`).set(bearer('a'))
    .send({ connection: { next_rest: 'y'.repeat(9000) } });
  expect(rest.status).toBe(400);
  const resources = await request(app).put(`${url}/${A}/resources`).set(bearer('a'))
    .send({ enabled_resources: ['items'], resource_configs: { items: { next_resources: 'y'.repeat(9000) } } });
  expect(resources.status).toBe(400);
  const graphql = await request(graphqlApp).post('/graphql').set(bearer('a')).send({
    query: 'mutation($id: ID!, $input: UpdateConnectorConfigInput!) { updateConnectorConfiguration(id: $id, input: $input) { id } }',
    variables: { id: A, input: { options: { next_graphql: 'y'.repeat(9000) } } },
  });
  expect(graphql.body.errors[0].extensions.code).toBe('BAD_USER_INPUT');
  const hub = await request(app).put('/api/v1/hub/connectors/alpha').set(bearer('a'))
    .send({ connection: { next_hub: 'y'.repeat(9000) } });
  expect(hub.status).toBe(400);
  const graphqlConnection = await request(graphqlApp).post('/graphql').set(bearer('a')).send({
    query: 'mutation($id: ID!, $input: UpdateConnectorConfigInput!) { updateConnectorConfiguration(id: $id, input: $input) { id } }',
    variables: { id: A, input: { connection: { next_graphql_connection: 'y'.repeat(9000) } } },
  });
  expect(graphqlConnection.body.errors[0].extensions.code).toBe('BAD_USER_INPUT');
  expect(await stored()).toEqual(before);
  expect((await documents(A)).connection).toMatchObject({ auth: { token: SECRET }, chunk_6: 'x'.repeat(9000) });
  expect(JSON.stringify([rest.body, resources.body, graphql.body, hub.body, graphqlConnection.body])).not.toContain(SECRET);
});

it('never logs stored secrets, SQL text or pg DETAIL when the result CHECK rejects a real client query', async () => {
  await query('UPDATE connector_configurations SET connection = $1::jsonb WHERE id = $2',
    [JSON.stringify({ token: SECRET, padding_key_long_name: 'x'.repeat(62_000) }), A]);
  await declareSecrets('additional');
  const sql = 'UPDATE connector_configurations SET connection = public.connector_jsonb_merge(connection, $1::jsonb) WHERE id = $2';
  const params = [JSON.stringify({ more: 'y'.repeat(5_000) }), A];
  const logged = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
  try {
    await expect(realPostgres.query(sql, params)).rejects.toMatchObject({
      code: '23514', constraint: 'connector_config_json_budget', detail: expect.stringContaining(SECRET),
    });
    await expect(realPostgres.transaction(async client => {
      await client.query(sql, params);
    })).rejects.toMatchObject({ code: '23514', constraint: 'connector_config_json_budget' });
    const graphql = await request(graphqlApp).post('/graphql').set(bearer('a')).send({
      query: 'mutation($id: ID!, $input: UpdateConnectorConfigInput!) { updateConnectorConfiguration(id: $id, input: $input) { id } }',
      variables: { id: A, input: { options: { additional: 'z'.repeat(5_000) } } },
    });
    expect(graphql.body.errors[0].extensions.code).toBe('BAD_USER_INPUT');
    const hub = await request(app).put('/api/v1/hub/connectors/alpha').set(bearer('a'))
      .send({ connection: { additional: 'z'.repeat(5_000) } });
    expect(hub.status).toBe(400);
    const pgLogs = logged.mock.calls.filter(([message]) => message.startsWith('PostgreSQL '));
    expect(pgLogs).toHaveLength(4);
    for (const [, metadata] of pgLogs) {
      expect(metadata).toEqual(expect.objectContaining({
        code: '23514', constraint: 'connector_config_json_budget',
        table: 'connector_configurations', severity: 'ERROR',
      }));
    }
    const output = JSON.stringify(logged.mock.calls);
    expect(output).not.toContain(SECRET);
    expect(output).not.toContain('Failing row contains');
    expect(output).not.toContain('UPDATE connector_configurations');
    expect(logged.mock.calls.some(([, metadata]) => metadata &&
      ['detail', 'where', 'parameters', 'text', 'error'].some(field => Object.prototype.hasOwnProperty.call(metadata, field)))).toBe(false);
  } finally {
    logged.mockRestore();
  }
});

it('counts array elements in the combined stored-document limit', async () => {
  const points = Array(4075).fill(0);
  await query('UPDATE connector_configurations SET resource_configs = $1::jsonb WHERE id = $2',
    [JSON.stringify({ points }), A]);
  const before = (await query('SELECT resource_configs FROM connector_configurations WHERE id = $1', [A])).rows;
  const response = await request(app).put(`${url}/${A}`).set(bearer('a')).send({
    options: { extras: Object.fromEntries(Array.from({ length: 24 }, (_, index) => [`item_${index}`, index])) },
  });
  expect(response.status).toBe(400);
  expect((await query('SELECT resource_configs FROM connector_configurations WHERE id = $1', [A])).rows).toEqual(before);
});

it('bounds stored JSON even when optional columns are SQL NULL', async () => {
  await query('UPDATE connector_configurations SET connection = $1::jsonb, options = NULL, resource_configs = NULL WHERE id = $2',
    [JSON.stringify({ payload: 'x'.repeat(62_000) }), A]);
  await declareSecrets('additional');
  const result = await request(app).put(`${url}/${A}`).set(bearer('a'))
    .send({ connection: { additional: 'y'.repeat(4_000) } });
  expect(result.status).toBe(400);
  expect((await query('SELECT options, resource_configs FROM connector_configurations WHERE id = $1', [A])).rows)
    .toEqual([{ options: null, resource_configs: null }]);
});

it('merges 48 sibling objects with bounded SQL and preserves unrelated stored keys', async () => {
  const patch = Object.fromEntries(Array.from({ length: 48 }, (_, index) =>
    [`item_${index}`, { value: index }]));
  await declareSecrets(...Object.keys(patch));
  const { query: sql, values } = buildUpdateQuery(A, { options: patch }, [ORG_A, false]);
  expect(sql!.length).toBeLessThan(512);
  expect(values).toHaveLength(4);
  const updated = await request(app).put(`${url}/${A}`).set(bearer('a')).send({ connection: patch });
  expect(updated.status).toBe(200);
  expect((await documents(A)).connection).toMatchObject({ auth: { token: SECRET }, item_0: { value: 0 }, item_47: { value: 47 } });
});

it('rejects oversized, over-wide and over-deep JSON patches at REST, GraphQL and hub boundaries', async () => {
  const tooManyKeys = Object.fromEntries(Array.from({ length: 4097 }, (_, index) => [`key_${index}`, index]));
  const rest = await request(app).put(`${url}/${A}`).set(bearer('a')).send({ connection: tooManyKeys });
  expect(rest.status).toBe(400);
  let tooDeep: unknown = { leaf: true };
  for (let depth = 0; depth < 13; depth++) tooDeep = { child: tooDeep };
  const graphql = await request(graphqlApp).post('/graphql').set(bearer('a')).send({
    query: 'mutation($id: ID!, $input: UpdateConnectorConfigInput!) { updateConnectorConfiguration(id: $id, input: $input) { id } }',
    variables: { id: A, input: { options: tooDeep } },
  });
  expect(graphql.body.errors[0].extensions.code).toBe('BAD_USER_INPUT');
  const hub = await request(app).put('/api/v1/hub/connectors/alpha').set(bearer('a'))
    .send({ connection: { oversized: 'x'.repeat(66_000) } });
  expect(hub.status).toBe(400);
  // Nested empty objects change nothing when merged, so only the bound on the submitted patch can refuse them.
  const noop = Object.fromEntries(Array.from({ length: 4097 }, (_, index) => [`key_${index}`, {}]));
  const restNoop = await request(app).put(`${url}/${A}`).set(bearer('a')).send({ connection: noop });
  const hubNoop = await request(app).put('/api/v1/hub/connectors/alpha').set(bearer('a')).send({ connection: noop });
  const graphqlNoop = await request(graphqlApp).post('/graphql').set(bearer('a')).send({
    query: 'mutation($id: ID!, $input: UpdateConnectorConfigInput!) { updateConnectorConfiguration(id: $id, input: $input) { id } }',
    variables: { id: A, input: { connection: noop } },
  });
  expect([restNoop.status, hubNoop.status, graphqlNoop.body.errors?.[0].extensions.code])
    .toEqual([400, 400, 'BAD_USER_INPUT']);
  expect(await documents(A)).toMatchObject({ connection: { auth: { token: SECRET } }, options: { nested: { secret: SECRET } } });
});

it('mounted GraphQL explicitly clears nonempty resource configs with a root empty object', async () => {
  const update = await request(graphqlApp).post('/graphql').set(bearer('a')).send({
    query: 'mutation($id: ID!, $input: UpdateConnectorConfigInput!) { updateConnectorConfiguration(id: $id, input: $input) { id } }',
    variables: { id: A, input: { resourceConfigs: {} } },
  });
  expect(update.body.errors).toBeUndefined();
  expect(update.body.data.updateConnectorConfiguration.id).toBe(A);
  expect((await query('SELECT resource_configs FROM connector_configurations WHERE id = $1', [A])).rows)
    .toEqual([{ resource_configs: {} }]);
});

it('mounted production GraphQL list and detail exclude stored credentials for JWT and API-key callers', async () => {
  const introspection = await request(graphqlApp).post('/graphql').set(bearer('a'))
    .send({ query: '{ __type(name: "ConnectorConfiguration") { fields { name } } }' });
  expect(introspection.body.errors).toBeUndefined();
  const fields = introspection.body.data.__type.fields.map((field: { name: string }) => field.name);
  expect(fields).not.toContain('connection');
  expect(fields).not.toContain('options');
  expect(fields).not.toContain('resourceConfigs');

  const previousMode = process.env['NODE_ENV'];
  process.env['NODE_ENV'] = 'production';
  const productionApp = express();
  let productionServer: ApolloServer<GraphQLContext> | undefined;
  try {
    ({ server: productionServer } = await createGraphQLServer(productionApp));
    const document = `query {
      connectorConfigurations { id name }
      connectorConfiguration(id: "${A}") { id name }
    }`;
    for (const headers of [bearer('a'), apiKey()]) {
      const response = await request(productionApp).post('/graphql').set(headers).send({ query: document });
      expect(response.status).toBe(200);
      expect(response.body.errors).toBeUndefined();
      expect(response.body.data.connectorConfigurations.map((row: { id: string }) => row.id)).toEqual([A]);
      expect(response.body.data.connectorConfiguration).toMatchObject({ id: A, name: 'alpha' });
      expect(JSON.stringify(response.body)).not.toContain(SECRET);
    }
  } finally {
    await productionServer?.stop();
    if (previousMode === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = previousMode;
  }
});

it('mounted GraphQL denies foreign and NULL-org update/delete/run exactly like missing for JWT and API key', async () => {
  const mutations = [
    'mutation($id: ID!) { updateConnectorConfiguration(id: $id, input: { enabled: false }) { id } }',
    'mutation($id: ID!) { deleteConnectorConfiguration(id: $id) { success } }',
    'mutation($id: ID!) { runConnector(id: $id) { id } }',
  ];
  const invoke = (document: string, id: string, headers: Record<string, string>) =>
    request(graphqlApp).post('/graphql').set(headers).send({ query: document, variables: { id } });
  for (const headers of [bearer('a'), apiKey()]) {
    for (const document of mutations) {
      const missing = await invoke(document, 'ffffffff-ffff-4fff-8fff-ffffffffffff', headers);
      expect(missing.status).toBe(200);
      expect(missing.body.errors[0].extensions.code).toBe('NOT_FOUND');
      for (const id of [B, LEGACY]) {
        const denied = await invoke(document, id, headers);
        expect(denied.status).toBe(200);
        expect(denied.body).toEqual(missing.body);
        expect(JSON.stringify(denied.body)).not.toContain(SECRET);
      }
    }
  }
  expect((await query('SELECT id, enabled FROM connector_configurations WHERE id IN ($1, $2) ORDER BY id', [B, LEGACY])).rows)
    .toEqual([{ id: B, enabled: true }, { id: LEGACY, enabled: true }]);
});

it('returns safe installed resource descriptors instead of silently dropping them', async () => {
  await query('UPDATE installed_connectors SET resources = $1::jsonb WHERE connector_type = $2', [
    JSON.stringify([{
      id: 'hosts', name: 'Hosts', description: 'Server inventory', ci_type: 'server',
      operations: ['extract', 'test_connection'], enabled_by_default: true,
      configuration_schema: { nested: { token: SECRET } }, field_mappings: { authorization: SECRET },
    }]), 'test',
  ]);
  const response = await request(app).get(`${url}/${A}/resources`).set(bearer('a'));
  expect(response.status).toBe(200);
  expect(response.body.data.available_resources).toEqual([{
    id: 'hosts', name: 'Hosts', description: 'Server inventory', ci_type: 'server',
    operations: ['extract', 'test_connection'], enabled_by_default: true,
  }]);
  expect(JSON.stringify(response.body)).not.toContain(SECRET);
});

it('serves installed template fields and safe resource mappings for connector deployment', async () => {
  await query('UPDATE installed_connectors SET resources = $1::jsonb, configuration_schema = $2::jsonb WHERE connector_type = $3', [
    JSON.stringify([{
      id: 'hosts', name: 'Hosts', ci_type: 'server', enabled_by_default: true,
      field_mappings: { name: 'hostname' },
      configuration_schema: { properties: { password: { default: SECRET } } },
    }]),
    JSON.stringify({ required: ['instance_url', 'password'], properties: {
      instance_url: { type: 'string', title: 'Instance URL' },
      password: { type: 'string', format: 'password', default: SECRET },
    } }),
    'test',
  ]);
  const list = await request(app).get('/api/v1/connectors/installed').set(bearer('a'));
  const detail = await request(app).get('/api/v1/connectors/installed/test').set(bearer('a'));
  expect([list.status, detail.status]).toEqual([200, 200]);
  for (const template of [list.body.data[0], detail.body.data]) {
    expect(template.configuration_schema.properties.instance_url.type).toBe('string');
    expect(template.configuration_schema.properties.password.format).toBe('password');
    expect(template.configuration_schema.properties.password.required).toBe(true);
    expect(template.metadata.resources).toEqual([expect.objectContaining({
      id: 'hosts', name: 'Hosts', enabled_by_default: true,
      field_mappings: { name: 'hostname' },
    })]);
    expect(JSON.stringify(template)).not.toContain(SECRET);
  }
  const context = { user: {
    _userId: 'b', _username: 'bob', _role: 'operator', _type: 'access', _organizationId: ORG_B,
  } } as any;
  const graphqlList = await connectorResolvers.Query.installedConnectors(null, {}, context);
  const graphqlDetail = await connectorResolvers.Query.installedConnector(null, { connectorType: 'test' }, context);
  const ownContext = { user: {
    _userId: 'a', _username: 'alice', _role: 'operator', _type: 'access', _organizationId: ORG_A,
  } } as any;
  const nested = await ConnectorConfigurationFieldResolvers.connector({ id: A, connectorType: 'test' }, {}, ownContext);
  for (const template of [graphqlList[0], graphqlDetail, nested] as any[]) {
    expect(template.configurationSchema.properties.password.format).toBe('password');
    expect(template.configurationSchema.properties.password.required).toBe(true);
    expect(template.resources[0].field_mappings).toEqual({ name: 'hostname' });
    expect(JSON.stringify(template)).not.toContain(SECRET);
  }
});

const MARKER = 'test-connector-secret-HAP4188';
const createDocument = 'mutation($input: CreateConnectorConfigInput!) { createConnectorConfiguration(input: $input) { id } }';
const updateDocument = 'mutation($id: ID!, $input: UpdateConnectorConfigInput!) { updateConnectorConfiguration(id: $id, input: $input) { id } }';
const graphqlWrite = (document: string, variables: Record<string, unknown>) =>
  request(graphqlApp).post('/graphql').set(bearer('a')).send({ query: document, variables });
const everyRow = () => query('SELECT * FROM connector_configurations ORDER BY id').then(result => result.rows);

it('keeps a submitted secret out of every stored column, response and log on each create and update path', async () => {
  await query(`UPDATE installed_connectors SET configuration_schema = $1::jsonb WHERE connector_type = 'test'`,
    [JSON.stringify({ endpoint: { type: 'text' }, api_token: { type: 'text', sensitive: true } })]);
  const manager = getIntegrationManager();
  const knownType = jest.spyOn(getConnectorRegistry(), 'hasConnectorType').mockReturnValue(true);
  const logs = (['error', 'warn', 'info', 'debug'] as const)
    .map(level => jest.spyOn(logger, level).mockImplementation(() => logger));
  const submitted = (path: string) => ({
    endpoint: `https://fake-${path}.test`, api_token: `${MARKER}-${path}-token`,
    undeclared: `${MARKER}-${path}-unknown`, nested: { value: `${MARKER}-${path}-nested` },
  });
  const responses: unknown[] = [];
  const expectSealed = async (id: string, connection: ReturnType<typeof submitted>) => {
    const [row] = (await query('SELECT row_to_json(c)::text AS row, connection FROM connector_configurations c WHERE id = $1',
      [id])).rows as Array<{ row: string; connection: unknown }>;
    expect(row!.row).not.toContain(MARKER);
    expect(row!.connection).toEqual({ endpoint: connection.endpoint });
    expect((await documents(id)).connection).toEqual(connection);
  };
  const created: string[] = [];
  try {
    const rest = await request(app).post(url).set(bearer('a'))
      .send({ name: 'sealed-rest', connector_type: 'test', connection: submitted('rest') });
    const graphql = await graphqlWrite(createDocument,
      { input: { name: 'sealed-graphql', connectorType: 'test', connection: submitted('graphql') } });
    const hub = await request(app).post('/api/v1/hub/connectors').set(bearer('a'))
      .send({ name: 'sealed-hub', type: 'test', connection: submitted('hub') });
    responses.push(rest.body, graphql.body, hub.body);
    expect([rest.status, hub.status, graphql.body.errors]).toEqual([201, 201, undefined]);
    created.push(rest.body.data.id, graphql.body.data.createConnectorConfiguration.id, hub.body.connector.id);
    await expectSealed(created[0]!, submitted('rest'));
    await expectSealed(created[1]!, submitted('graphql'));
    await expectSealed(created[2]!, submitted('hub'));

    const rotated = (path: string) => ({ ...submitted(path), api_token: `${MARKER}-${path}-rotated` });
    const patch = (path: string) => ({ api_token: rotated(path).api_token });
    const restUpdate = await request(app).put(`${url}/${created[0]}`).set(bearer('a')).send({ connection: patch('rest') });
    const graphqlUpdate = await graphqlWrite(updateDocument, { id: created[1], input: { connection: patch('graphql') } });
    const hubUpdate = await request(app).put('/api/v1/hub/connectors/sealed-hub').set(bearer('a'))
      .send({ connection: patch('hub') });
    responses.push(restUpdate.body, graphqlUpdate.body, hubUpdate.body);
    expect([restUpdate.status, hubUpdate.status, graphqlUpdate.body.errors]).toEqual([200, 200, undefined]);
    await expectSealed(created[0]!, rotated('rest'));
    await expectSealed(created[1]!, rotated('graphql'));
    await expectSealed(created[2]!, rotated('hub'));

    expect(JSON.stringify(responses)).not.toContain(MARKER);
    expect(JSON.stringify(responses)).not.toContain('connection_secrets');
    expect(JSON.stringify(logs.flatMap(spy => spy.mock.calls))).not.toContain(MARKER);
  } finally {
    for (const id of created) await manager.unregisterConnector(id);
    for (const spy of logs) spy.mockRestore();
    knownType.mockRestore();
  }
});

it('fails every save that holds a secret when the encryption key is missing, writing nothing', async () => {
  const key = process.env['CREDENTIAL_ENCRYPTION_KEY'];
  const knownType = jest.spyOn(getConnectorRegistry(), 'hasConnectorType').mockReturnValue(true);
  await declareSecrets('password');
  delete process.env['CREDENTIAL_ENCRYPTION_KEY'];
  resetEncryptionService();
  try {
    const before = await everyRow();
    const connection = { password: 'test-password-without-key' };
    const saves = [
      await request(app).post(url).set(bearer('a')).send({ name: 'keyless', connector_type: 'test', connection }),
      await request(app).put(`${url}/${A}`).set(bearer('a')).send({ connection, enabled: false }),
      await request(app).post('/api/v1/hub/connectors').set(bearer('a')).send({ name: 'keyless-hub', type: 'test', connection }),
      await request(app).put('/api/v1/hub/connectors/alpha').set(bearer('a')).send({ connection, enabled: false }),
    ];
    expect(saves.map(save => save.status)).toEqual([500, 500, 500, 500]);
    const create = await graphqlWrite(createDocument, { input: { name: 'keyless-graphql', connectorType: 'test', connection } });
    const update = await graphqlWrite(updateDocument, { id: A, input: { connection, enabled: false } });
    expect([create.body.errors?.length, update.body.errors?.length]).toEqual([1, 1]);
    expect(await everyRow()).toEqual(before);
  } finally {
    process.env['CREDENTIAL_ENCRYPTION_KEY'] = key;
    resetEncryptionService();
    knownType.mockRestore();
  }
});

it('refuses a connection that is not an object on each write path', async () => {
  const before = await everyRow();
  const knownType = jest.spyOn(getConnectorRegistry(), 'hasConnectorType').mockReturnValue(true);
  try {
    for (const connection of [['test-array'], null]) {
      const statuses = [
        (await request(app).post(url).set(bearer('a')).send({ name: 'shape', connector_type: 'test', connection })).status,
        (await request(app).put(`${url}/${A}`).set(bearer('a')).send({ connection })).status,
        (await request(app).post('/api/v1/hub/connectors').set(bearer('a')).send({ name: 'shape', type: 'test', connection })).status,
      ];
      expect(statuses).toEqual([400, 400, 400]);
      const update = await graphqlWrite(updateDocument, { id: A, input: { connection } });
      expect(update.body.errors[0].extensions.code).toBe('BAD_USER_INPUT');
    }
    const create = await graphqlWrite(createDocument, { input: { name: 'shape', connectorType: 'test', connection: 'test-string' } });
    expect(create.body.errors[0].extensions.code).toBe('BAD_USER_INPUT');
    expect(await everyRow()).toEqual(before);
  } finally {
    knownType.mockRestore();
  }
});

it('counts encrypted values against the stored byte and node limits', async () => {
  await declareSecrets('points');
  const before = await everyRow();
  const knownType = jest.spyOn(getConnectorRegistry(), 'hasConnectorType').mockReturnValue(true);
  try {
    // Under the 64 KiB patch limit as compact JSON, over the stored limit as jsonb text.
    const connection = Object.fromEntries(Array.from({ length: 1800 }, (_, index) =>
      [`k${String(index).padStart(4, '0')}`, 'x'.repeat(24)]));
    const rest = await request(app).post(url).set(bearer('a')).send({ name: 'large', connector_type: 'test', connection });
    const hub = await request(app).post('/api/v1/hub/connectors').set(bearer('a')).send({ name: 'large', type: 'test', connection });
    const graphql = await graphqlWrite(createDocument, { input: { name: 'large', connectorType: 'test', connection } });
    expect([rest.status, hub.status, graphql.body.errors[0].extensions.code]).toEqual([400, 400, 'BAD_USER_INPUT']);
    // Within the node limit on its own; over it with the documents already stored.
    const points = await request(app).put(`${url}/${A}`).set(bearer('a')).send({ connection: { points: Array(4090).fill(0) } });
    expect(points.status).toBe(400);
    expect(await everyRow()).toEqual(before);
  } finally {
    knownType.mockRestore();
  }
});

it('records encrypted values at the size PostgreSQL would have counted', async () => {
  const values: Array<Record<string, unknown>> = [
    { nested: { list: [1, [true, false, null], {}], empty: {}, none: [] } },
    { 'clé "quoted" \\ key': 'naïve 漢字 😀 \u2028 \u007f', control: 'a\b\f\n\r\t\u0001\u001f"\\/' },
    { numbers: [0, -0, 1.5, -12.25, 1e20, 1e21, -1.5e22, 1e-6, 1e-7, -1.25e-10, 9007199254740991] },
  ];
  for (const value of values) {
    const sealed = sealConnection(value, {});
    const [measured] = (await query(
      'SELECT octet_length($1::jsonb::text) AS bytes, public.connector_jsonb_nodes($1::jsonb) - 1 AS nodes',
      [JSON.stringify(value)])).rows;
    expect({ bytes: sealed.secretsBytes, nodes: sealed.secretsNodes }).toEqual(measured);
  }
  // connector_jsonb_nodes refuses a document nested deeper than 12 by reporting more than the limit.
  let deep: unknown = 'leaf';
  for (let depth = 0; depth < 13; depth++) deep = { child: deep };
  expect(sealConnection({ deep }, {}).secretsNodes).toBeGreaterThan(4096);
});

it('neither locks nor opens another organization\'s connection for an update', async () => {
  await declareSecrets('added');
  const run = query as ConnectorQuery;
  for (const [column, value] of [['id', B], ['name', 'beta'], ['name', 'legacy']] as const) {
    await expect(sealConnectionUpdate(run, { column, value, scope: [ORG_A, false] }, { added: 'test-added' }))
      .resolves.toBeNull();
  }
  const own = await sealConnectionUpdate(run, { column: 'name', value: 'beta', scope: [ORG_B, false] }, { added: 'test-added' });
  expect(openConnection(own!.connection, own!.secrets)).toEqual({ client_secret: SECRET, added: 'test-added' });
  const before = await everyRow();
  const foreign = await graphqlWrite(updateDocument, { id: B, input: { connection: { added: 'test-added' } } });
  expect(foreign.body.errors[0].extensions.code).toBe('NOT_FOUND');
  expect(await everyRow()).toEqual(before);
});

it('merges a connection patch in memory exactly as connector_jsonb_merge does in SQL', async () => {
  const cases: Array<[unknown, unknown]> = [
    [{ auth: { token: 'test-t', user: 'old' }, keep: 1 }, { auth: { user: 'new' } }],
    [{ auth: { token: 'test-t' } }, { auth: {}, added: {}, deeper: { inner: {} } }],
    [{ list: [1, 2], auth: { token: 'test-t' }, flag: true }, { list: [{}], auth: null, flag: {} }],
    [{ auth: 'test-old', list: [1] }, { auth: { user: 'new' }, list: { user: 'new' } }],
    [null, { user: 'new' }],
    ['test-scalar', { user: 'new' }],
    [{ keep: 1 }, {}],
  ];
  for (const [base, patch] of cases) {
    const [row] = (await query('SELECT public.connector_jsonb_merge($1::jsonb, $2::jsonb) AS merged',
      [JSON.stringify(base), JSON.stringify(patch)])).rows as Array<{ merged: unknown }>;
    expect(mergeConnectionPatch(base, patch)).toEqual(row!.merged);
  }
});

const REFUSED = 'Connector target refused';

it('refuses an internal target on every save path with one fixed message and writes nothing', async () => {
  const knownType = jest.spyOn(getConnectorRegistry(), 'hasConnectorType').mockReturnValue(true);
  const hub = '/api/v1/hub/connectors';
  const internal = [
    { connection: { base_url: 'http://10.0.0.5' } },
    { connection: { host: 'inside.example' } },
    { connection: { host: 'fe80::1' } },
    { options: { webhook: 'http://[::1]/hook' } },
    { resource_configs: { items: { endpoint: 'http://169.254.169.254/latest' } } },
  ];
  try {
    const before = await everyRow();
    for (const target of internal) {
      const { resource_configs: resourceConfigs, ...shared } = target;
      const body = { name: 'inside', connector_type: 'test', connection: {}, ...target };
      const rest = [
        await request(app).post(url).set(bearer('a')).send(body),
        await request(app).put(`${url}/${A}`).set(bearer('a')).send({ ...target, enabled: false }),
      ];
      if (resourceConfigs) {
        rest.push(await request(app).put(`${url}/${A}/resources`).set(bearer('a'))
          .send({ enabled_resources: ['items'], resource_configs: resourceConfigs }));
      } else {
        // The hub does not write resource configurations.
        rest.push(
          await request(app).post(hub).set(bearer('a')).send({ name: 'inside', type: 'test', ...shared }),
          await request(app).put(`${hub}/alpha`).set(bearer('a')).send({ ...shared, enabled: false }),
        );
      }
      for (const response of rest) {
        expect([response.status, response.body.message]).toEqual([400, REFUSED]);
      }
      const input = { ...shared, ...(resourceConfigs && { resourceConfigs }) };
      for (const response of [
        await graphqlWrite(createDocument, { input: { name: 'inside', connectorType: 'test', connection: {}, ...input } }),
        await graphqlWrite(updateDocument, { id: A, input: { ...input, enabled: false } }),
      ]) {
        expect(response.body.errors.map((error: any) => [error.message, error.extensions.code]))
          .toEqual([[REFUSED, 'BAD_USER_INPUT']]);
      }
    }
    expect(await everyRow()).toEqual(before);
  } finally {
    knownType.mockRestore();
  }
});

it('saves a public target, and answers another organization\'s configuration as missing before judging the target', async () => {
  const saved = await request(app).put(`${url}/${A}`).set(bearer('a'))
    .send({ connection: { base_url: 'https://public.example', auth: { token: SECRET } } });
  expect(saved.status).toBe(200);
  const resources = await request(app).put(`${url}/${A}/resources`).set(bearer('a'))
    .send({ enabled_resources: ['items'], resource_configs: { items: { endpoint: 'https://public.example/items' } } });
  expect(resources.status).toBe(200);

  const before = await everyRow();
  const inside = { connection: { base_url: 'http://10.0.0.5' }, resource_configs: { items: 'http://10.0.0.5' } };
  const foreign = [
    await request(app).put(`${url}/${B}`).set(bearer('a')).send(inside),
    await request(app).put(`${url}/${B}/resources`).set(bearer('a')).send({ enabled_resources: ['items'], ...inside }),
    await request(app).put('/api/v1/hub/connectors/beta').set(bearer('a')).send(inside),
  ];
  expect(foreign.map(response => response.status)).toEqual([404, 404, 404]);
  expect(await everyRow()).toEqual(before);
});

it('opens only the ranges the server operator listed: no request can add to the list or read it', async () => {
  const env = 'CMDB_CONNECTOR_INTERNAL_ALLOWLIST';
  const original = process.env[env];
  process.env[env] = '10.99.0.0/16';
  try {
    // A caller's own list, under every name the server's list could go by.
    const own = { [env]: '10.0.0.5', connector_internal_allowlist: ['10.0.0.5'], internal_allowlist: '10.0.0.5' };
    const inside = { ...own, options: own, connection: { base_url: 'http://10.0.0.5', auth: { token: SECRET } } };
    const before = await everyRow();
    for (const response of [
      await request(app).post(url).set(bearer('a')).send({ name: 'own-list', connector_type: 'test', ...inside }),
      await request(app).put(`${url}/${A}`).set(bearer('a')).send(inside),
    ]) {
      expect([response.status, response.body.message]).toEqual([400, REFUSED]);
      expect(JSON.stringify(response.body)).not.toContain('10.99.0.0/16');
    }
    expect(await everyRow()).toEqual(before);

    const created = await request(app).post(url).set(bearer('a'))
      .send({ name: 'listed', connector_type: 'test', connection: { base_url: 'http://10.99.3.4' } });
    const updated = await request(app).put(`${url}/${A}`).set(bearer('a'))
      .send({ connection: { base_url: 'http://10.99.200.1', auth: { token: SECRET } } });
    const listed = await request(app).get(url).set(bearer('a'));
    const read = await request(app).get(`${url}/${A}`).set(bearer('a'));
    expect([created, updated, listed, read].map(response => response.status)).toEqual([201, 200, 200, 200]);
    expect((await documents(A)).connection.base_url).toBe('http://10.99.200.1');
    for (const response of [created, updated, listed, read]) {
      expect(JSON.stringify(response.body)).not.toContain('10.99.0.0/16');
    }
  } finally {
    if (original === undefined) delete process.env[env];
    else process.env[env] = original;
  }
});

const SECRETS_REQUIRED = 'Changing where this connector connects requires its saved secrets to be supplied again';
const hubAlpha = '/api/v1/hub/connectors/alpha';
const graphqlUpdate = (input: Record<string, unknown>) => graphqlWrite(updateDocument, { id: A, input });
const saved = {
  base_url: 'https://saved.example', api_token: 'saved-token', client_secret: 'saved-undeclared', sync_direction: 'import',
  headers: { Authorization: 'saved-header', 'X-Key': 'saved-key' },
};

/** A connector as saved: a target, a declared secret and a secret the schema does not know (OAuth fields). */
async function saveConnector(): Promise<void> {
  await query(`UPDATE installed_connectors SET configuration_schema = $1::jsonb WHERE connector_type = 'test'`,
    [JSON.stringify({ properties: {
      base_url: { type: 'string' }, verify_ssl: { type: 'boolean' }, ca_bundle: { type: 'string' },
      devices: { type: 'object' }, sync_direction: { type: 'string' }, api_token: { type: 'string', sensitive: true },
    } })]);
  await query('UPDATE connector_configurations SET connection = $1::jsonb WHERE id = $2', [JSON.stringify(saved), A]);
}

it('refuses to move a saved secret to a new target on every update path, writing nothing', async () => {
  await saveConnector();
  const before = await everyRow();
  const redirects: Array<Record<string, unknown>> = [
    { base_url: 'https://attacker.example' },
    { base_url: '' },
    { verify_ssl: false },
    { ca_bundle: 'test-other-ca' },
    { devices: { last_scan_days: 1 } },
    { proxy: 'https://attacker.example' },
    // One secret supplied again, the other kept.
    { base_url: 'https://attacker.example', api_token: 'saved-token' },
    // An empty object changes nothing when merged, so it supplies nothing.
    { base_url: 'https://attacker.example', api_token: {}, client_secret: {}, headers: saved.headers },
    // A nested secret is supplied only when all of it is.
    { base_url: 'https://attacker.example', api_token: 'a', client_secret: 'c', headers: { Authorization: 'a' } },
  ];
  for (const connection of redirects) {
    for (const response of [
      await request(app).put(`${url}/${A}`).set(bearer('a')).send({ connection, enabled: false }),
      await request(app).put(hubAlpha).set(bearer('a')).send({ connection, enabled: false }),
    ]) {
      expect([response.status, response.body.message]).toEqual([400, SECRETS_REQUIRED]);
    }
    const graphql = await graphqlUpdate({ connection, enabled: false });
    expect(graphql.body.errors.map((error: any) => [error.message, error.extensions.code]))
      .toEqual([[SECRETS_REQUIRED, 'BAD_USER_INPUT']]);
  }
  expect(await everyRow()).toEqual(before);
});

it('moves a connector when every saved secret is supplied again, on every update path', async () => {
  await saveConnector();
  const moved = (path: string) => ({
    base_url: `https://${path}.example`, verify_ssl: false, api_token: `${path}-token`, client_secret: `${path}-client`,
    headers: { Authorization: `${path}-header`, 'X-Key': `${path}-key` },
  });
  const rest = await request(app).put(`${url}/${A}`).set(bearer('a')).send({ connection: moved('rest') });
  expect(rest.status).toBe(200);
  expect((await documents(A)).connection).toEqual({ ...saved, ...moved('rest') });
  const graphql = await graphqlUpdate({ connection: moved('graphql') });
  expect(graphql.body.errors).toBeUndefined();
  expect((await documents(A)).connection).toEqual({ ...saved, ...moved('graphql') });
  const hub = await request(app).put(hubAlpha).set(bearer('a')).send({ connection: moved('hub') });
  expect(hub.status).toBe(200);
  expect((await documents(A)).connection).toEqual({ ...saved, ...moved('hub') });
});

it('needs no secret to rename, reschedule, rotate one secret or send the same target again', async () => {
  await saveConnector();
  const unchanged = { base_url: saved.base_url, verify_ssl: true, ca_bundle: '', sync_direction: 'export' };
  const rest = [
    await request(app).put(`${url}/${A}`).set(bearer('a')).send({ description: 'renamed', schedule: '0 0 * * *' }),
    await request(app).put(`${url}/${A}`).set(bearer('a')).send({ connection: unchanged }),
    await request(app).put(`${url}/${A}`).set(bearer('a')).send({ connection: { api_token: 'rotated' } }),
    await request(app).put(hubAlpha).set(bearer('a')).send({ schedule: '0 1 * * *', connection: unchanged }),
  ];
  expect(rest.map(response => response.status)).toEqual([200, 200, 200, 200]);
  const graphql = await graphqlUpdate({ name: 'renamed', connection: unchanged });
  expect(graphql.body.errors).toBeUndefined();
  expect((await documents(A)).connection).toEqual({ ...saved, ...unchanged, api_token: 'rotated' });
});

it('applies the JSON size limit on every update path before it looks up any target', async () => {
  const list = Array(5000).fill('http://10.0.0.5');
  for (const response of [
    await request(app).put(`${url}/${A}`).set(bearer('a')).send({ options: { list } }),
    await request(app).put(`${url}/${A}/resources`).set(bearer('a'))
      .send({ enabled_resources: ['items'], resource_configs: { items: { list } } }),
    await request(app).put(hubAlpha).set(bearer('a')).send({ options: list }),
  ]) {
    expect([response.status, response.body.message]).toEqual([400, 'Connector JSON exceeds size, node, key or depth limit']);
  }
  const graphql = await graphqlUpdate({ resourceConfigs: { items: { list } } });
  expect(graphql.body.errors[0].message).toBe('Connector JSON exceeds size, node, key or depth limit');
});
