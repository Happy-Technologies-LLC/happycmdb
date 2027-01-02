// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-4186: what the definition form shows is stored and read back. Real routes, validation, service and SQL (PGlite).
import { fork } from 'child_process';
import { once } from 'events';
import { readFileSync } from 'fs';
import { join } from 'path';
import express from 'express';
import request from 'supertest';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

const host = fork(join(__dirname, 'fixtures/pglite-host.cjs'), [], { serialization: 'advanced' });
let nextId = 0;
const pending = new Map<number, { resolve: (rows: Record<string, unknown>[]) => void; reject: (error: Error) => void }>();
host.on('message', (reply: { id: number; rows: Record<string, unknown>[]; error?: string }) => {
  const operation = pending.get(reply.id);
  if (!operation) throw new Error('Unexpected database reply');
  pending.delete(reply.id);
  if (reply.error) operation.reject(new Error(reply.error));
  else operation.resolve(reply.rows);
});
function send(op: 'query' | 'exec', sql: string, params: unknown[] = []): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: (rows) => resolve({ rows, rowCount: rows.length }), reject });
    host.send({ id, op, sql, params });
  });
}
const query = (sql: string, params?: unknown[]) => send('query', sql, params);
const db = { query, getClient: async () => ({ query, release: () => undefined }) };

jest.mock('@cmdb/database', () => ({ getPostgresClient: () => db, queueManager: {} }));
jest.mock('../../../auth/auth-bootstrap', () => {
  const pass = () => (_req: unknown, _res: unknown, next: () => void) => next();
  return {
    getAuthMiddleware: () => ({
      requirePermission: pass, requireRole: pass, requirePlatformAdmin: pass, requireOrganization: pass,
    }),
  };
});

import { DISCOVERY_TARGET_REFUSED } from '@cmdb/common';
import { discoveryDefinitionRoutes } from '../discovery-definition.routes';
import { discoveryAgentRoutes } from '../discovery-agent.routes';

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  const organization = req.get('x-test-org') === 'b' ? ORG_B : ORG_A;
  (req as typeof req & { user: object }).user = { _userId: `user-of-${organization}`, _role: 'operator', _organizationId: organization };
  next();
});
app.use('/definitions', discoveryDefinitionRoutes);
app.use('/agents', discoveryAgentRoutes);

beforeAll(async () => {
  const migrations = join(__dirname, '../../../../../database/src/postgres/migrations');
  const schema = readFileSync(join(migrations, '001_complete_schema.sql'), 'utf8');
  const table = (name: string) => {
    const ddl = schema.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]*?\\n\\);`));
    if (!ddl) throw new Error(`Missing ${name} schema`);
    return ddl[0];
  };
  await send('exec', `${table('discovery_definitions')} ${table('discovery_agents')}
    ALTER TABLE discovery_definitions ADD COLUMN organization_id UUID;
    ALTER TABLE discovery_agents ADD COLUMN organization_id UUID;`);
  await send('exec', readFileSync(join(migrations, '066_discovery_admission_switches.sql'), 'utf8'));
  const agents: Array<[string, string | null, string[]]> = [
    ['agent-a1', ORG_A, ['0.0.0.0/0']],
    ['agent-a2', ORG_A, ['198.18.0.0/15']],
    ['agent-b1', ORG_B, ['0.0.0.0/0']],
    ['agent-ownerless', null, ['0.0.0.0/0']],
  ];
  for (const [agentId, organizationId, networks] of agents) {
    await query(
      `INSERT INTO discovery_agents (agent_id, hostname, provider_capabilities, reachable_networks, organization_id)
       VALUES ($1, $1, $2, $3::cidr[], $4)`,
      [agentId, ['nmap'], networks, organizationId],
    );
  }
}, 30000);
afterAll(async () => {
  const exited = once(host, 'exit');
  host.kill();
  await exited;
});

let sequence = 0;
const body = (extra: Record<string, unknown> = {}) => ({
  name: `definition-${sequence++}`, provider: 'nmap', method: 'agentless', config: { targets: ['8.8.8.8'] }, ...extra,
});
const create = (extra: Record<string, unknown> = {}) => request(app).post('/definitions').send(body(extra));
async function created(extra: Record<string, unknown> = {}): Promise<string> {
  const response = await create(extra);
  expect(response.status).toBe(201);
  return response.body.data.id;
}
const update = (id: string, changes: Record<string, unknown>) => request(app).put(`/definitions/${id}`).send(changes);
const read = async (id: string) => (await request(app).get(`/definitions/${id}`)).body.data;
const listed = async (id: string) =>
  (await request(app).get('/definitions')).body.data.find((definition: { id: string }) => definition.id === id);
const stored = async (id: string) => (await query('SELECT * FROM discovery_definitions WHERE id = $1', [id])).rows[0];
const storedCount = async () => (await query('SELECT count(*)::int AS count FROM discovery_definitions')).rows[0].count;

it('a definition created with an agent reads back with method agent and that agent, also after the edit changes it', async () => {
  const response = await create({ method: 'agent', agent_id: 'agent-a1' });
  expect(response.status).toBe(201);
  const id = response.body.data.id;
  const expected = { method: 'agent', agent_id: 'agent-a1' };
  expect(response.body.data).toMatchObject(expected);
  expect(await read(id)).toMatchObject(expected);
  expect(await listed(id)).toMatchObject(expected);

  const changed = await update(id, { method: 'agent', agent_id: 'agent-a2' });
  expect(changed.status).toBe(200);
  expect(changed.body.data).toMatchObject({ method: 'agent', agent_id: 'agent-a2' });
  expect(await read(id)).toMatchObject({ method: 'agent', agent_id: 'agent-a2' });
  expect(await listed(id)).toMatchObject({ method: 'agent', agent_id: 'agent-a2' });
});

it('an agent_id of another organization is refused exactly as an unknown one, on create and update, and nothing is written', async () => {
  const id = await created({ method: 'agent', agent_id: 'agent-a1', description: 'kept' });
  const before = await stored(id);
  const count = await storedCount();
  const refusal = { success: false, error: 'Not Found', message: 'Agent not found' };

  for (const agentId of ['agent-b1', 'agent-ownerless', 'agent-unknown']) {
    const refusedCreate = await create({ method: 'agent', agent_id: agentId });
    const refusedUpdate = await update(id, { agent_id: agentId, description: 'changed' });
    expect([refusedCreate.status, refusedCreate.body]).toEqual([404, refusal]);
    expect([refusedUpdate.status, refusedUpdate.body]).toEqual([404, refusal]);
  }

  expect(await storedCount()).toBe(count);
  expect(await stored(id)).toEqual(before);
});

it('an agentless definition stores no agent, on create and after switching to agentless', async () => {
  const agentless = await created({ agent_id: 'agent-a1' });
  expect((await stored(agentless)).agent_id).toBeNull();

  for (const changes of [{ method: 'agentless' }, { method: 'agentless', agent_id: 'agent-a1' }]) {
    const id = await created({ method: 'agent', agent_id: 'agent-a1' });
    expect((await update(id, changes)).status).toBe(200);
    expect((await stored(id)).agent_id).toBeNull();
    expect((await read(id)).method).toBe('agentless');
  }
});

it('schedule null clears the stored expression and an omitted schedule leaves it unchanged', async () => {
  const id = await created({ schedule: '0 2 * * *' });

  expect((await update(id, { description: 'other change' })).status).toBe(200);
  expect((await stored(id)).schedule).toBe('0 2 * * *');

  expect((await update(id, { schedule: null })).status).toBe(200);
  expect((await stored(id)).schedule).toBeNull();
});

it('field mappings round-trip through create, read, list and edit, and an empty map removes them all', async () => {
  const mappings = { name: 'tags.Name', ip_address: 'PrivateIpAddress' };
  const response = await create({ field_mappings: mappings });
  expect(response.status).toBe(201);
  const id = response.body.data.id;
  expect(response.body.data.field_mappings).toEqual(mappings);
  expect((await read(id)).field_mappings).toEqual(mappings);
  expect((await listed(id)).field_mappings).toEqual(mappings);

  const edited = { hostname: 'Tags.0.Value' };
  const changed = await update(id, { field_mappings: edited });
  expect(changed.status).toBe(200);
  expect(changed.body.data.field_mappings).toEqual(edited);
  expect((await update(id, { description: 'unrelated' })).status).toBe(200);
  expect((await read(id)).field_mappings).toEqual(edited);

  expect((await update(id, { field_mappings: {} })).status).toBe(200);
  expect((await stored(id)).field_mappings).toEqual({});
});

it('a field mapping map beyond its bounds is a 400 on create and update, and nothing is written or stripped', async () => {
  const entries = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`target_${index}`, 'source']));
  const long = 'x'.repeat(256);
  const id = await created({ field_mappings: { name: 'Name' } });
  const before = await stored(id);
  const count = await storedCount();

  const invalid: Array<[string, unknown]> = [
    ['101 entries', entries(101)],
    ['an empty key', { '': 'source' }],
    ['an empty value', { name: '' }],
    ['a 256 character key', { [long]: 'source' }],
    ['a 256 character value', { name: long }],
    ['a number value', { name: 'Name', ip_address: 5 }],
    ['an object value', { name: { path: 'Name' } }],
    ['a list', ['Name']],
  ];
  for (const [label, fieldMappings] of invalid) {
    const refusedCreate = await create({ field_mappings: fieldMappings });
    const refusedUpdate = await update(id, { field_mappings: fieldMappings });
    expect([label, refusedCreate.status, refusedUpdate.status]).toEqual([label, 400, 400]);
  }
  // Built as text: a literal `__proto__` key in an object would set the prototype instead.
  const prototypeKey = `{"name":"prototype-key","provider":"nmap","method":"agentless","field_mappings":{"__proto__":"source"}}`;
  const json = { 'content-type': 'application/json' };
  expect((await request(app).post('/definitions').set(json).send(prototypeKey)).status).toBe(400);
  expect((await request(app).put(`/definitions/${id}`).set(json).send(prototypeKey)).status).toBe(400);

  expect(await storedCount()).toBe(count);
  expect(await stored(id)).toEqual(before);

  const bounds = { ...entries(99), ['k'.repeat(255)]: 'v'.repeat(255) };
  const atBounds = await create({ field_mappings: bounds });
  expect(atBounds.status).toBe(201);
  expect((await stored(atBounds.body.data.id)).field_mappings).toEqual(bounds);
});

it('a description emptied on edit is stored empty', async () => {
  const id = await created({ description: 'before' });

  expect((await update(id, { description: '' })).status).toBe(200);

  expect((await stored(id)).description).toBe('');
});

it('find-best selects a covering agent for a single public IPv4 address and refuses guarded targets', async () => {
  const findBest = (target: string) => request(app).post('/agents/find-best').send({ targetNetworks: [target], provider: 'nmap' });

  // agent-a1 covers 0.0.0.0/0, so every refusal below comes from the target guard, not from coverage.
  await expect(findBest('8.8.8.8')).resolves.toMatchObject({ status: 200, body: { data: { agent_id: 'agent-a1' } } });
  for (const target of ['203.0.113.10', '10.0.0.1', '10.0.0.0/8', '8.0.0.0/8']) {
    await expect(findBest(target)).resolves.toMatchObject({ status: 400, body: { error: DISCOVERY_TARGET_REFUSED } });
  }
});
