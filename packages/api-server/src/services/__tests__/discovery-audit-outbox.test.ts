// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-4349: discovery stops without the audit chain, and the drainer that appends them later. Real services, audit
// chain and SQL (PGlite, one connection: a transaction holds it until release).
import { fork } from 'child_process';
import { once } from 'events';
import { readFileSync } from 'fs';
import { join } from 'path';

const ORG = '11111111-1111-4111-8111-111111111111';
const DEFINITION = '33333333-3333-4333-8333-333333333333';

const host = fork(join(__dirname, '../../rest/routes/__tests__/fixtures/pglite-host.cjs'), [], { serialization: 'advanced' });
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

const mockStatements: string[] = [];
let mockFree: Promise<void> = Promise.resolve();
const mockRun = (sql: string, params?: unknown[]) => { mockStatements.push(sql); return query(sql, params); };
const mockPostgres = {
  query: mockRun,
  getClient: async () => {
    const previous = mockFree;
    let release!: () => void;
    mockFree = new Promise<void>(resolve => { release = resolve; });
    await previous;
    return { query: mockRun, release };
  },
};
jest.mock('@cmdb/database', () => {
  const audit = jest.requireActual('../../../../database/src/postgres/audit.service');
  return {
    appendAuditEntry: audit.appendAuditEntry,
    auditChainReady: audit.auditChainReady,
    getPostgresClient: () => mockPostgres,
    getNeo4jClient: () => ({ assertJournalReady: async () => undefined }),
    queueManager: { getQueue: () => ({ add: async () => undefined }) },
  };
});

import { setOrganizationDiscovery } from '../discovery-admission.service';
import { drainDiscoveryAuditOutbox, startDiscoveryAuditDrainer } from '../discovery-audit-outbox';
import { DiscoveryDefinitionService } from '../discovery-definition.service';

const by = { actor: 'platform', organizationId: ORG, ip: '203.0.113.7', userAgent: 'test-agent' };
const outbox = async () => (await query(
  'SELECT action, entity_id, occurred_at FROM discovery_audit_outbox ORDER BY occurred_at')).rows;
const audits = async () => (await query(
  `SELECT entity_type::text, entity_id, action::text, actor, organization_id::text, metadata, host(ip_address) AS ip,
     user_agent, prev_hash, entry_hash FROM audit_log ORDER BY timestamp`)).rows;
const stop = (entityId: string) => query(
  `INSERT INTO discovery_audit_outbox (actor, organization_id, action, entity_id)
   VALUES ('platform', $1, 'organization.disable', $2)`, [ORG, entityId]);

beforeAll(async () => {
  delete process.env['AUDIT_CHAIN_KEY'];
  const migrations = join(__dirname, '../../../../database/src/postgres/migrations');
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
beforeEach(async () => {
  await send('exec', 'DELETE FROM discovery_audit_outbox; DELETE FROM audit_log; DELETE FROM discovery_tenant_switches');
  mockStatements.length = 0;
});

// First: the chain kernel is built once per process, from the first key it sees.
it('records stops without AUDIT_CHAIN_KEY, refuses to switch on, and appends each stop once after recovery', async () => {
  await query(
    `INSERT INTO discovery_definitions (id, name, provider, method, config, created_by, organization_id, schedule_enabled)
     VALUES ($1, 'nightly', 'nmap', 'agentless', '{"targets":["8.8.8.8"]}', 'platform', $2, true)`, [DEFINITION, ORG]);

  await expect(setOrganizationDiscovery(false, by)).resolves.toBeNull();
  await expect(new DiscoveryDefinitionService().disableSchedule(DEFINITION, ORG, 'platform', {})).resolves.not.toBeNull();
  await expect(setOrganizationDiscovery(true, by)).resolves.toMatchObject({ status: 503 });
  expect((await query('SELECT enabled FROM discovery_tenant_switches')).rows).toEqual([{ enabled: false }]);
  const stops = await outbox();
  expect(stops.map(row => [row['action'], row['entity_id']]))
    .toEqual([['organization.disable', ORG], ['schedule.disable', DEFINITION]]);

  await drainDiscoveryAuditOutbox();
  expect(await outbox()).toEqual(stops);
  expect(await audits()).toEqual([]);

  process.env['AUDIT_CHAIN_KEY'] = 'cd'.repeat(32);
  await drainDiscoveryAuditOutbox();
  await drainDiscoveryAuditOutbox();

  expect(await outbox()).toEqual([]);
  const entries = await audits();
  expect(entries.map(({ prev_hash: _previous, entry_hash: _hash, ...entry }) => entry)).toEqual([
    { entity_type: 'DISCOVERY', entity_id: ORG, action: 'UPDATE', actor: 'platform', organization_id: ORG,
      metadata: { operation: 'organization.disable', organization_id: ORG, stopped_at: stops[0]!['occurred_at'].toISOString() },
      ip: '203.0.113.7', user_agent: 'test-agent' },
    { entity_type: 'DISCOVERY', entity_id: DEFINITION, action: 'UPDATE', actor: 'platform', organization_id: ORG,
      metadata: { operation: 'schedule.disable', organization_id: ORG, stopped_at: stops[1]!['occurred_at'].toISOString() },
      ip: null, user_agent: null },
  ]);
  expect(entries[0]!['entry_hash']).toMatch(/^[0-9a-f]{64}$/);
  expect(entries[1]!['prev_hash']).toBe(entries[0]!['entry_hash']);
});

it('keeps the row when the append fails and appends it on the next drain', async () => {
  await stop('first');
  await send('exec', 'ALTER TABLE audit_log RENAME TO audit_log_away');
  try {
    await drainDiscoveryAuditOutbox();
    expect(await outbox()).toHaveLength(1);
  } finally {
    await send('exec', 'ALTER TABLE audit_log_away RENAME TO audit_log');
  }
  await drainDiscoveryAuditOutbox();
  expect(await outbox()).toEqual([]);
  expect((await audits()).map(entry => entry['entity_id'])).toEqual(['first']);
});

it('appends one row once when two drains see it at the same time', async () => {
  await stop('contested');
  await Promise.all([drainDiscoveryAuditOutbox(), drainDiscoveryAuditOutbox()]);
  expect((await audits()).map(entry => entry['entity_id'])).toEqual(['contested']);
  expect(await outbox()).toEqual([]);
});

it('drains at start and then every 60 seconds, until stopped', async () => {
  const drains = () => mockStatements.filter(sql => sql.startsWith('SELECT id FROM discovery_audit_outbox')).length;
  const appended = async (count: number) => {
    // The database answers over IPC: real I/O, which fake timers leave running.
    while ((await audits()).length < count) await new Promise(resolve => setImmediate(resolve));
    for (let turn = 0; turn < 20; turn++) await query('SELECT 1');
  };
  await stop('at-start');
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
  let stopDrainer = (): void => undefined;
  try {
    stopDrainer = startDiscoveryAuditDrainer();
    await appended(1);
    await stop('later');
    jest.advanceTimersByTime(59_999);
    expect(drains()).toBe(1);
    jest.advanceTimersByTime(1);
    expect(drains()).toBe(2);
    await appended(2);
    stopDrainer();
    jest.advanceTimersByTime(180_000);
    expect(drains()).toBe(2);
  } finally {
    stopDrainer();
    jest.useRealTimers();
  }
});
