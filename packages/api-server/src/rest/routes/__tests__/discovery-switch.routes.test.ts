// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-4349: PUT /discovery/switch. Real authentication middleware, route, service, audit chain append and SQL (PGlite);
// the user store and the journal readiness probes are the boundaries that are stood in.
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
const pending = new Map<number, { resolve: (rows: Record<string, any>[]) => void; reject: (error: Error) => void }>();
host.on('message', (reply: { id: number; rows: Record<string, any>[]; error?: string; code?: string }) => {
  const operation = pending.get(reply.id)!;
  pending.delete(reply.id);
  if (reply.error) operation.reject(Object.assign(new Error(reply.error), { code: reply.code }));
  else operation.resolve(reply.rows);
});
function send(op: 'query' | 'exec', sql: string, params: unknown[] = []): Promise<{ rows: Record<string, any>[]; rowCount: number }> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: rows => resolve({ rows, rowCount: rows.length }), reject });
    host.send({ id, op, sql, params });
  });
}
const query = (sql: string, params?: unknown[]) => send('query', sql, params);

const mockState = { chainReady: true, journalReady: true, chainRefuses: false };
const mockRun = (sql: string, params?: unknown[]) => query(sql, params);
jest.mock('@cmdb/database', () => {
  const audit = jest.requireActual('../../../../../database/src/postgres/audit.service');
  return {
    appendAuditEntry: async (...args: unknown[]) => {
      if (mockState.chainRefuses) throw new Error('synthetic chain refusal');
      return audit.appendAuditEntry(...args);
    },
    auditChainReady: () => mockState.chainReady,
    getPostgresClient: () => ({ query: mockRun, getClient: async () => ({ query: mockRun, release: () => undefined }) }),
    getNeo4jClient: () => ({ assertJournalReady: async () => {
      if (!mockState.journalReady) throw new Error('synthetic journal schema not ready');
    } }),
    queueManager: { getQueue: () => ({ add: async () => undefined }) },
  };
});

interface Account { role: string; organization?: string; platform?: boolean; id?: string }
const mockAccounts: Record<string, Account> = {
  viewer: { role: 'viewer', organization: ORG_A },
  operator: { role: 'operator', organization: ORG_A },
  admin: { role: 'admin', organization: ORG_A },
  seeded: { role: 'admin', organization: ORG_A, platform: true, id: 'user-admin-001' },
  'platform-no-org': { role: 'admin', platform: true },
  platform: { role: 'admin', organization: ORG_A, platform: true },
  'platform-b': { role: 'admin', organization: ORG_B, platform: true },
};
jest.mock('../../../auth/auth-bootstrap', () => {
  const { AuthMiddleware } = jest.requireActual('../../../middleware/auth.middleware');
  const identity = (credential: string) => {
    const name = credential.replace(/^(token|key)-/, '');
    const account = mockAccounts[name];
    if (!account) throw new Error('unknown credential');
    return { _userId: account.id ?? name, _username: name, _role: account.role, _type: 'access',
      ...(account.organization ? { _organizationId: account.organization } : {}) };
  };
  const service = {
    verifyToken: async (token: string) => identity(token),
    verifyApiKey: async (key: string) => identity(key),
    findEnabledUser: async (userId: string) => {
      const found = Object.entries(mockAccounts).find(([name, account]) => (account.id ?? name) === userId);
      return found ? { _id: userId, _username: found[0], _email: `${found[0]}@test.invalid`,
        _platformAdmin: found[1].platform === true } : null;
    },
  };
  const middleware = new AuthMiddleware(service, { apiKeys: { headerName: 'x-api-key', enabled: true } });
  return { getAuthMiddleware: () => middleware };
});

import { getAuthMiddleware } from '../../../auth/auth-bootstrap';
import { discoverySwitchRoutes } from '../discovery-switch.routes';

const app = express();
app.use(express.json({ strict: false }));
app.use(getAuthMiddleware().authenticate());
app.use('/discovery/switch', discoverySwitchRoutes);

const as = (user: string) => ({ authorization: `Bearer token-${user}` });
const put = (body: unknown, user = 'platform') => request(app).put('/discovery/switch').set(as(user))
  .set('content-type', 'application/json').send(JSON.stringify(body));

const switches = async () => (await query(
  'SELECT organization_id, enabled, updated_by FROM discovery_tenant_switches ORDER BY organization_id')).rows;
const history = async () => (await query('SELECT scope, enabled FROM discovery_switch_history ORDER BY changed_at')).rows;
const outbox = async () => (await query(
  'SELECT actor, organization_id, action, entity_id FROM discovery_audit_outbox ORDER BY occurred_at')).rows;
const audits = async () => (await query(
  `SELECT entity_type::text, entity_id, action::text, actor, organization_id::text, metadata->>'operation' AS operation,
     entry_hash IS NOT NULL AS chained FROM audit_log ORDER BY timestamp`)).rows;
const nothing = async () => expect([await switches(), await history(), await outbox()]).toEqual([[], [], []]);

beforeAll(async () => {
  process.env['AUDIT_CHAIN_KEY'] = 'ab'.repeat(32);
  const migrations = join(__dirname, '../../../../../database/src/postgres/migrations');
  const read = (file: string) => readFileSync(join(migrations, file), 'utf8');
  const schema = read('001_complete_schema.sql');
  const statement = (pattern: RegExp) => schema.match(pattern)![0];
  await send('exec', `
    ${statement(/CREATE TYPE audit_action AS ENUM \([\s\S]*?\n\);/)}
    ${statement(/CREATE TYPE audit_entity_type AS ENUM \([\s\S]*?\n\);/)}
    ${statement(/CREATE TYPE audit_actor_type AS ENUM \([\s\S]*?\n\);/)}
    ${statement(/CREATE TABLE IF NOT EXISTS audit_log \([\s\S]*?\n\);/)}
    ${read('003_audit_hash_chain.sql')}
    ALTER TABLE audit_log ADD COLUMN organization_id UUID;
    ${statement(/CREATE TABLE IF NOT EXISTS discovery_definitions \([\s\S]*?\n\);/)}
    ALTER TABLE discovery_definitions ADD COLUMN organization_id UUID;`);
  await send('exec', read('066_discovery_admission_switches.sql'));
}, 30000);
afterAll(async () => {
  delete process.env['AUDIT_CHAIN_KEY'];
  const exited = once(host, 'exit');
  host.kill();
  await exited;
});
beforeEach(() => { Object.assign(mockState, { chainReady: true, journalReady: true, chainRefuses: false }); });
afterEach(async () => {
  await send('exec', `DELETE FROM discovery_tenant_switches; DELETE FROM discovery_switch_history;
    DELETE FROM discovery_audit_outbox; DELETE FROM audit_log`);
});

it.each([
  ['anonymous', {}, 401, undefined],
  ['viewer', as('viewer'), 403, 'PLATFORM_ADMIN_REQUIRED'],
  ['operator (write)', as('operator'), 403, 'PLATFORM_ADMIN_REQUIRED'],
  ['role admin, not platform', as('admin'), 403, 'PLATFORM_ADMIN_REQUIRED'],
  ["platform administrator's API key", { 'x-api-key': 'key-platform' }, 403, 'PLATFORM_ADMIN_REQUIRED'],
  ['seeded admin', as('seeded'), 403, 'PLATFORM_ADMIN_REQUIRED'],
  ['platform administrator without organization', as('platform-no-org'), 403, 'ORGANIZATION_REQUIRED'],
] as Array<[string, Record<string, string>, number, string | undefined]>)(
  'refuses %s and changes nothing', async (_name, headers, status, code) => {
    for (const enabled of [true, false]) {
      const reply = await request(app).put('/discovery/switch').set(headers).send({ enabled });
      expect([reply.status, reply.body.code]).toEqual([status, code]);
    }
    await nothing();
    expect(await audits()).toEqual([]);
  });

it.each([
  ['an empty object', {}], ['a string', { enabled: 'true' }], ['a number', { enabled: 1 }], ['null', { enabled: null }],
  ['an extra key', { enabled: true, organization_id: ORG_B }], ['a list', [true]], ['a bare boolean', true],
])('answers 400 to %s and changes nothing', async (_name, body) => {
  expect((await put(body)).status).toBe(400);
  await nothing();
});

it('turns on with one chained audit entry and a history row', async () => {
  const reply = await put({ enabled: true });
  expect([reply.status, reply.body]).toEqual([200, { success: true, data: { enabled: true } }]);
  expect(await switches()).toEqual([{ organization_id: ORG_A, enabled: true, updated_by: 'platform' }]);
  expect(await history()).toEqual([{ scope: ORG_A, enabled: true }]);
  expect(await audits()).toEqual([{ entity_type: 'DISCOVERY', entity_id: ORG_A, action: 'UPDATE', actor: 'platform',
    organization_id: ORG_A, operation: 'organization.enable', chained: true }]);
  expect(await outbox()).toEqual([]);
});

it.each([
  ['the audit chain key is missing', () => { mockState.chainReady = false; }],
  ['the journal schema is not ready', () => { mockState.journalReady = false; }],
])('does not turn on when %s', async (_name, breakIt) => {
  breakIt();
  const reply = await put({ enabled: true });
  expect([reply.status, reply.body.code]).toEqual([503, 'JOURNAL_UNAVAILABLE']);
  await nothing();
});

it('does not turn on when the audit append fails', async () => {
  await send('exec', 'ALTER TABLE audit_log RENAME TO audit_log_away');
  try {
    const reply = await put({ enabled: true });
    expect([reply.status, reply.body.code]).toEqual([503, 'JOURNAL_UNAVAILABLE']);
    await nothing();
  } finally {
    await send('exec', 'ALTER TABLE audit_log_away RENAME TO audit_log');
  }
});

// No statement fails here, so the transaction stays usable: only the rollback keeps the switch off.
it('does not turn on when the chain refuses the entry outside the database', async () => {
  mockState.chainRefuses = true;
  const reply = await put({ enabled: true });
  expect([reply.status, reply.body.code]).toEqual([503, 'JOURNAL_UNAVAILABLE']);
  await nothing();
});

it('turns off without the audit chain, leaving an outbox row', async () => {
  await put({ enabled: true });
  mockState.chainReady = false;
  mockState.journalReady = false;
  await send('exec', 'ALTER TABLE audit_log RENAME TO audit_log_away');
  try {
    const reply = await put({ enabled: false });
    expect([reply.status, reply.body]).toEqual([200, { success: true, data: { enabled: false } }]);
  } finally {
    await send('exec', 'ALTER TABLE audit_log_away RENAME TO audit_log');
  }
  expect(await switches()).toEqual([{ organization_id: ORG_A, enabled: false, updated_by: 'platform' }]);
  expect(await history()).toEqual([{ scope: ORG_A, enabled: true }, { scope: ORG_A, enabled: false }]);
  expect(await outbox()).toEqual(
    [{ actor: 'platform', organization_id: ORG_A, action: 'organization.disable', entity_id: ORG_A }]);
});

it('changes only the caller\'s own organization', async () => {
  await put({ enabled: true });
  await put({ enabled: true }, 'platform-b');
  await put({ enabled: false }, 'platform-b');
  expect((await switches()).map(row => [row['organization_id'], row['enabled']]))
    .toEqual([[ORG_A, true], [ORG_B, false]]);
  expect((await outbox()).map(row => row['organization_id'])).toEqual([ORG_B]);
});
