// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-4349 on the integration suite's disposable PostgreSQL/Timescale (all migrations, 066 included) and Neo4j:
 * the admission gates against the real journal schema, and discovery stops while another transaction holds the audit
 * chain lock. Mounted REST with real JWTs; only the identity directory is stubbed.
 */
import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { getPostgresClient } from '@cmdb/database';
import { loadConfig } from '@cmdb/common';

const ORG = randomUUID();
const user = { _id: 'hap4349-p', _username: 'hap4349-p', _role: 'admin' as const, _enabled: true,
  _organizationId: ORG, _platformAdmin: true };
jest.mock('../../src/auth/neo4j-auth.repository', () => ({
  Neo4jAuthRepository: jest.fn(() => ({ findUserById: async (id: string) => (id === user._id ? user : null) })),
}));

import { JWTService } from '../../src/auth/jwt.service';
import { getAuthMiddleware } from '../../src/auth/auth-bootstrap';
import { discoveryDefinitionRoutes } from '../../src/rest/routes/discovery-definition.routes';
import { discoverySwitchRoutes } from '../../src/rest/routes/discovery-switch.routes';
import { drainDiscoveryAuditOutbox } from '../../src/services/discovery-audit-outbox';

const sql = getPostgresClient();
const jwt = new JWTService(loadConfig().auth.jwt);
const app = express();
app.use(express.json());
app.use('/api/v1', getAuthMiddleware().authenticate());
app.use('/api/v1/discovery/switch', discoverySwitchRoutes);
app.use('/api/v1/discovery/definitions', discoveryDefinitionRoutes);
const auth = () => ({ authorization: `Bearer ${jwt.generateAccessToken(user._id, user._username, user._role, ORG, 0,
  Math.floor(Date.now() / 1000))}` });
const post = (path: string, body?: object) => request(app).post(`/api/v1${path}`).set(auth()).send(body ?? {});
const setSwitch = (enabled: boolean) => request(app).put('/api/v1/discovery/switch').set(auth()).send({ enabled });
const rows = async (text: string, params: unknown[] = []) => (await sql.query(text, params)).rows;
const enabled = async () =>
  (await rows('SELECT enabled FROM discovery_tenant_switches WHERE organization_id = $1', [ORG]))[0]?.enabled;
const outbox = async () => (await rows(
  'SELECT action FROM discovery_audit_outbox WHERE organization_id = $1 ORDER BY occurred_at', [ORG])).map(row => row.action);
const audited = async () => (await rows(
  `SELECT metadata->>'operation' AS operation, entry_hash FROM audit_log
   WHERE organization_id = $1 AND entity_type = 'DISCOVERY' ORDER BY timestamp`, [ORG]));

const ENVIRONMENT = { DISCOVERY_EXECUTION_ENABLED: 'true', DISCOVERY_SCHEDULER_ENABLED: 'true',
  DISCOVERY_EXCLUDED_CIDRS: '9.9.9.0/24' };
const saved = Object.fromEntries(Object.keys(ENVIRONMENT).map(name => [name, process.env[name]]));
beforeAll(() => { Object.assign(process.env, ENVIRONMENT); });
afterAll(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rows('DELETE FROM discovery_definitions WHERE organization_id = $1', [ORG]);
  await rows('DELETE FROM discovery_audit_outbox WHERE organization_id = $1', [ORG]);
  await rows('DELETE FROM discovery_tenant_switches WHERE organization_id = $1', [ORG]);
  await rows('DELETE FROM discovery_switch_history WHERE scope = $1', [ORG]);
});

let definition: { id: string; revision: string };

it('with every gate passing, run and enable still answer the cutover 503 and write no approval', async () => {
  const created = await post('/discovery/definitions', { name: `hap4349-${ORG}`, provider: 'nmap', method: 'agentless',
    config: { targets: ['8.8.8.8'] }, schedule: '0 * * * *' }).expect(201);
  definition = created.body.data;
  const closed = await post(`/discovery/definitions/${definition.id}/run`, { revision: definition.revision });
  expect([closed.status, closed.body.code]).toEqual([409, 'ORGANIZATION_DISABLED']);

  await setSwitch(true).expect(200);
  for (const action of ['run', 'schedule/enable']) {
    const reply = await post(`/discovery/definitions/${definition.id}/${action}`, { revision: definition.revision });
    expect([reply.status, reply.body.message]).toEqual([503, 'Discovery execution is disabled until the journaled cutover']);
  }
  expect(await rows('SELECT schedule_enabled, approved_revision FROM discovery_definitions WHERE id = $1', [definition.id]))
    .toEqual([{ schedule_enabled: false, approved_revision: null }]);
  expect((await audited()).map(row => row.operation)).toEqual(['organization.enable']);
});

it('stops while the audit chain lock is held, refuses to switch on, and appends each stop once afterwards', async () => {
  await rows(`UPDATE discovery_definitions SET schedule_enabled = true, approved_revision = $2 WHERE id = $1`,
    [definition.id, definition.revision]);
  const holder = await sql.getClient();
  try {
    await holder.query('BEGIN');
    await holder.query(`SELECT pg_advisory_xact_lock(hashtext('global'))`);

    await setSwitch(false).expect(200);
    await post(`/discovery/definitions/${definition.id}/schedule/disable`).expect(200);
    const on = await setSwitch(true);
    expect([on.status, on.body.code]).toEqual([503, 'JOURNAL_UNAVAILABLE']);
    expect(await enabled()).toBe(false);

    await drainDiscoveryAuditOutbox();
    expect(await outbox()).toEqual(['organization.disable', 'schedule.disable']);
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }

  // Two replicas draining at once.
  await Promise.all([drainDiscoveryAuditOutbox(), drainDiscoveryAuditOutbox()]);

  expect(await outbox()).toEqual([]);
  const entries = await audited();
  expect(entries.map(row => row.operation).sort())
    .toEqual(['organization.disable', 'organization.enable', 'schedule.disable']);
  expect(entries.every(row => /^[0-9a-f]{64}$/.test(row.entry_hash))).toBe(true);
}, 60000);
