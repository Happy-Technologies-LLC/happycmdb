// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-4349: who may run, enable and disable discovery, and when. Real authentication middleware, routes, controller,
// services, egress policy and SQL (PGlite); the user store, DNS, the queue and the journal readiness probes are the
// boundaries that are stood in.
import { fork } from 'child_process';
import { randomUUID } from 'crypto';
import { once } from 'events';
import { readFileSync } from 'fs';
import { join } from 'path';
import express from 'express';
import request from 'supertest';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const CRED_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001';
const CRED_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002';
const CUTOVER = { success: false, error: 'Service Unavailable',
  message: 'Discovery execution is disabled until the journaled cutover' };

const host = fork(join(__dirname, 'fixtures/pglite-host.cjs'), [], { serialization: 'advanced' });
let nextId = 0;
const pending = new Map<number, { resolve: (rows: Record<string, any>[]) => void; reject: (error: Error) => void }>();
host.on('message', (reply: { id: number; rows: Record<string, any>[]; error?: string }) => {
  const operation = pending.get(reply.id)!;
  pending.delete(reply.id);
  if (reply.error) operation.reject(new Error(reply.error)); else operation.resolve(reply.rows);
});
function send(op: 'query' | 'exec', sql: string, params: unknown[] = []): Promise<{ rows: Record<string, any>[]; rowCount: number }> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: rows => resolve({ rows, rowCount: rows.length }), reject });
    host.send({ id, op, sql, params });
  });
}
const query = (sql: string, params?: unknown[]) => send('query', sql, params);

const mockState = { switchUnreadable: false, chainReady: true, journalReady: true };
const mockQueue = { add: jest.fn(), getRepeatableJobs: jest.fn() };
const mockRun = (sql: string, params?: unknown[]) => {
  if (mockState.switchUnreadable && sql.includes('FROM discovery_tenant_switches')) {
    return Promise.reject(new Error('synthetic switch store failure'));
  }
  return query(sql, params);
};
jest.mock('@cmdb/database', () => ({
  getPostgresClient: () => ({ query: mockRun, getClient: async () => ({ query: mockRun, release: () => undefined }) }),
  queueManager: { getQueue: () => mockQueue, addRepeatableJob: (...args: unknown[]) => mockQueue.add(...args) },
  auditChainReady: () => mockState.chainReady,
  getNeo4jClient: () => ({ assertJournalReady: async () => {
    if (!mockState.journalReady) throw new Error('synthetic journal schema not ready');
  } }),
}));
jest.mock('dns/promises', () => ({ lookup: jest.fn() }));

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
  const name = (value: string) => value.replace(/^(token|key)-/, '');
  const identity = (credential: string) => {
    const account = mockAccounts[name(credential)];
    if (!account) throw new Error('unknown credential');
    return { _userId: account.id ?? name(credential), _username: name(credential), _role: account.role, _type: 'access',
      ...(account.organization ? { _organizationId: account.organization } : {}) };
  };
  const service = {
    verifyToken: async (token: string) => identity(token),
    verifyApiKey: async (key: string) => identity(key),
    findEnabledUser: async (userId: string) => {
      const found = Object.entries(mockAccounts).find(([key, account]) => (account.id ?? key) === userId);
      return found ? { _id: userId, _username: found[0], _email: `${found[0]}@test.invalid`,
        _platformAdmin: found[1].platform === true } : null;
    },
  };
  const middleware = new AuthMiddleware(service, { apiKeys: { headerName: 'x-api-key', enabled: true } });
  return { getAuthMiddleware: () => middleware };
});

import { lookup } from 'dns/promises';
import { getAuthMiddleware } from '../../../auth/auth-bootstrap';
import { discoveryDefinitionRoutes } from '../discovery-definition.routes';

const app = express();
app.use(express.json());
app.use(getAuthMiddleware().authenticate());
app.use('/definitions', discoveryDefinitionRoutes);

const as = (user: string) => ({ authorization: `Bearer token-${user}` });
const DNS: Record<string, string[]> = {
  'public.example.test': ['8.8.8.8', '2606:4700:4700::1111'],
  'private.example.test': ['10.1.2.3'],
  'mixed.example.test': ['8.8.8.8', '192.168.1.10'],
  'excluded.example.test': ['9.9.9.9'],
};
const dns = lookup as unknown as jest.Mock;

beforeEach(() => {
  Object.assign(mockState, { switchUnreadable: false, chainReady: true, journalReady: true });
  process.env['DISCOVERY_EXECUTION_ENABLED'] = 'true';
  process.env['DISCOVERY_SCHEDULER_ENABLED'] = 'true';
  process.env['DISCOVERY_EXCLUDED_CIDRS'] = '9.9.9.0/24, 2620:fe::fe';
  dns.mockImplementation(async (hostname: string) => {
    const answers = DNS[hostname];
    if (!answers) throw new Error('ENOTFOUND');
    return answers.map(address => ({ address, family: address.includes(':') ? 6 : 4 }));
  });
});

beforeAll(async () => {
  const migrations = join(__dirname, '../../../../../database/src/postgres/migrations');
  const schema = readFileSync(join(migrations, '001_complete_schema.sql'), 'utf8');
  const ddl = schema.match(/CREATE TABLE IF NOT EXISTS discovery_definitions \([\s\S]*?\n\);/)![0];
  await send('exec', `${ddl}
    ALTER TABLE discovery_definitions ADD COLUMN organization_id UUID;
    CREATE TABLE credentials (id UUID PRIMARY KEY, protocol TEXT NOT NULL, organization_id UUID, created_by TEXT);
    ${readFileSync(join(migrations, '066_discovery_admission_switches.sql'), 'utf8')}`);
  await query(`INSERT INTO credentials VALUES ($1, 'ssh_password', $3, 'platform'), ($2, 'ssh_key', $3, 'platform')`,
    [CRED_1, CRED_2, ORG_A]);
}, 30000);
afterAll(async () => {
  const exited = once(host, 'exit');
  host.kill();
  await exited;
});
afterEach(async () => {
  await send('exec', 'DELETE FROM discovery_definitions; DELETE FROM discovery_tenant_switches; DELETE FROM discovery_audit_outbox');
});

const switchOn = (organization = ORG_A, enabled = true) => query(
  `INSERT INTO discovery_tenant_switches (organization_id, enabled, updated_by) VALUES ($1, $2, 'test')
   ON CONFLICT (organization_id) DO UPDATE SET enabled = EXCLUDED.enabled`, [organization, enabled]);

interface Row {
  provider: string; method: string; config: unknown; schedule: string | null; is_active: boolean;
  credential_id: string | null; credential_set_id: string | null; field_mappings: unknown; organization_id: string;
  schedule_enabled: boolean;
}
const baseRow = (): Row => ({
  provider: 'nmap', method: 'agentless', config: { targets: ['public.example.test'] }, schedule: '0 * * * *',
  is_active: true, credential_id: null, credential_set_id: null, field_mappings: null, organization_id: ORG_A,
  schedule_enabled: false,
});
/** Writes the row past the save-time rules, as an older image or an operator could have. */
async function seed(over: Partial<Row> = {}): Promise<string> {
  const row = { ...baseRow(), ...over };
  const id = randomUUID();
  await query(
    `INSERT INTO discovery_definitions (id, name, provider, method, config, schedule, is_active, credential_id,
       credential_set_id, field_mappings, organization_id, created_by, schedule_enabled, schedule_enabled_by,
       schedule_enabled_at, approved_revision)
     VALUES ($1::uuid, $1::text, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'platform', $11,
       CASE WHEN $11 THEN 'approver' END, CASE WHEN $11 THEN now() END, CASE WHEN $11 THEN 'approved' END)`,
    [id, row.provider, row.method, JSON.stringify(row.config), row.schedule, row.is_active, row.credential_id,
      row.credential_set_id, row.field_mappings === null ? null : JSON.stringify(row.field_mappings),
      row.organization_id, row.schedule_enabled]);
  return id;
}
const stored = async (id: string) => (await query('SELECT * FROM discovery_definitions WHERE id = $1', [id])).rows[0]!;
const approval = async (id: string) => {
  const row = await stored(id);
  return [row['schedule_enabled'], row['schedule_enabled_by'], row['approved_revision'], row['schedule_enabled_at'] !== null];
};
const APPROVED = [true, 'approver', 'approved', true];
const CLEARED = [false, null, null, false];
const detail = async (id: string, user = 'platform') => (await request(app).get(`/definitions/${id}`).set(as(user))).body.data;
const outbox = async () => (await query(
  'SELECT actor, organization_id, action, entity_id FROM discovery_audit_outbox ORDER BY occurred_at')).rows;

type Action = 'run' | 'schedule/enable' | 'schedule/disable';
const post = (id: string, action: Action, body?: object, user = 'platform') => {
  const call = request(app).post(`/definitions/${id}/${action}`).set(as(user));
  return body ? call.send(body) : call;
};

describe('the gate: platform administrator JWT session, then organization', () => {
  const callers: Array<[string, Record<string, string>, number, string | undefined]> = [
    ['anonymous', {}, 401, undefined],
    ['viewer', as('viewer'), 403, 'PLATFORM_ADMIN_REQUIRED'],
    ['operator (write)', as('operator'), 403, 'PLATFORM_ADMIN_REQUIRED'],
    ['role admin, not platform', as('admin'), 403, 'PLATFORM_ADMIN_REQUIRED'],
    ["platform administrator's API key", { 'x-api-key': 'key-platform' }, 403, 'PLATFORM_ADMIN_REQUIRED'],
    ['seeded admin', as('seeded'), 403, 'PLATFORM_ADMIN_REQUIRED'],
    ['platform administrator without organization', as('platform-no-org'), 403, 'ORGANIZATION_REQUIRED'],
  ];
  const actions: Action[] = ['run', 'schedule/enable', 'schedule/disable'];

  it.each(callers)('refuses %s on run, enable and disable and changes nothing', async (_name, headers, status, code) => {
    await switchOn();
    const id = await seed({ schedule_enabled: true });
    const revision = (await detail(id)).revision;
    for (const action of actions) {
      const reply = await request(app).post(`/definitions/${id}/${action}`).set(headers).send({ revision });
      expect([action, reply.status, reply.body.code]).toEqual([action, status, code]);
    }
    expect(await approval(id)).toEqual(APPROVED);
    expect(await outbox()).toEqual([]);
    expect(mockQueue.add).not.toHaveBeenCalled();
  });

  it('lets a platform administrator through: run and enable answer the cutover 503, disable succeeds', async () => {
    await switchOn();
    const id = await seed({ schedule_enabled: true });
    const revision = (await detail(id)).revision;
    for (const action of ['run', 'schedule/enable'] as const) {
      const reply = await post(id, action, { revision });
      expect([reply.status, reply.body]).toEqual([503, CUTOVER]);
    }
    // Nothing enqueued, no approval written or changed.
    expect(await approval(id)).toEqual(APPROVED);
    expect(mockQueue.add).not.toHaveBeenCalled();
    expect((await post(id, 'schedule/disable')).status).toBe(200);
  });

  it('writes no approval when every gate passes for a definition that has none', async () => {
    await switchOn();
    const id = await seed();
    const reply = await post(id, 'schedule/enable', { revision: (await detail(id)).revision });
    expect([reply.status, reply.body]).toEqual([503, CUTOVER]);
    expect(await approval(id)).toEqual(CLEARED);
  });

  it('answers a missing, malformed or foreign id with one 404, on run, enable and disable', async () => {
    await switchOn();
    const foreign = await seed({ organization_id: ORG_B, schedule_enabled: true });
    const refusal = { success: false, error: 'Not Found', code: 'DEFINITION_NOT_FOUND',
      message: 'Discovery definition not found' };
    for (const id of [foreign, randomUUID(), 'not-a-uuid']) {
      for (const action of actions) {
        const reply = await post(id, action, { revision: 'x' });
        expect([reply.status, reply.body]).toEqual([404, refusal]);
      }
    }
    expect(await approval(foreign)).toEqual(APPROVED);
    expect(await outbox()).toEqual([]);
  });
});

/** One failure applied on top of a definition that would otherwise pass. */
interface Failure {
  code: string;
  status?: Partial<Record<'run' | 'enable', number>>;
  enableOnly?: boolean;
  row?: (row: Row) => void | Promise<void>;
  apply?: () => unknown;
  revision?: string;
}
const config = (row: Row) => row.config as { targets: string[]; scanOptions?: object; credentials?: object };
const addTarget = (row: Row, target: string) => { row.config = { ...config(row), targets: [...config(row).targets, target] }; };
const approveOthers = (count: number) => async () => {
  for (let index = 0; index < count; index++) await seed({ schedule_enabled: true });
};
// In the order of the checks.
const failures: Record<string, Failure> = {
  notFound: { code: 'DEFINITION_NOT_FOUND', row: row => { row.organization_id = ORG_B; } },
  disabled: { code: 'DISCOVERY_DISABLED', apply: () => { delete process.env['DISCOVERY_EXECUTION_ENABLED']; } },
  scheduler: { code: 'SCHEDULER_DISABLED', enableOnly: true,
    apply: () => { delete process.env['DISCOVERY_SCHEDULER_ENABLED']; } },
  exclusions: { code: 'EXCLUSIONS_UNCONFIGURED', apply: () => { delete process.env['DISCOVERY_EXCLUDED_CIDRS']; } },
  organization: { code: 'ORGANIZATION_DISABLED', apply: () => switchOn(ORG_A, false) },
  volume: { code: 'TARGET_REFUSED', status: { run: 400, enable: 409 }, row: row => addTarget(row, '8.8.0.0/21') },
  unsafe: { code: 'CONFIG_MIGRATION_REQUIRED',
    row: row => { row.config = { ...config(row), credentials: { password: 'fake-planted-secret' } }; } },
  changed: { code: 'DEFINITION_CHANGED', revision: 'stale' },
  inactive: { code: 'DEFINITION_INACTIVE', row: row => { row.is_active = false; } },
  credential: { code: 'CREDENTIAL_RUNS_UNAVAILABLE', row: row => { row.credential_set_id = CRED_1; } },
  provider: { code: 'PROVIDER_UNSUPPORTED', row: row => { row.provider = 'snmp'; } },
  method: { code: 'METHOD_UNSUPPORTED', row: row => { row.method = 'agent'; } },
  scan: { code: 'SCAN_MODE_UNSUPPORTED',
    row: row => { row.config = { ...config(row), scanOptions: { osDetection: true } }; } },
  fields: { code: 'FIELD_MAPPINGS_UNSUPPORTED', row: row => { row.field_mappings = { name: 'hostname' }; } },
  scheduleMissing: { code: 'SCHEDULE_MISSING', enableOnly: true, row: row => { row.schedule = null; } },
  scheduleUnsupported: { code: 'SCHEDULE_UNSUPPORTED', enableOnly: true, row: row => { row.schedule = '* * * * *'; } },
  scheduleLimit: { code: 'SCHEDULE_LIMIT', enableOnly: true, row: approveOthers(5) },
  target: { code: 'TARGET_REFUSED', status: { run: 400, enable: 409 },
    row: row => addTarget(row, 'private.example.test') },
  journal: { code: 'JOURNAL_UNAVAILABLE', status: { run: 503, enable: 503 },
    apply: () => { mockState.chainReady = false; } },
};

async function refused(mode: 'run' | 'enable', names: string[]) {
  await switchOn();
  const row = baseRow();
  let revision: string | undefined;
  for (const name of names) await failures[name]!.row?.(row);
  const id = await seed(row);
  for (const name of names) await failures[name]!.apply?.();
  revision = (await detail(id, row.organization_id === ORG_A ? 'platform' : 'platform-b'))?.revision ?? 'stale';
  if (names.some(name => failures[name]!.revision)) revision = 'stale';
  const before = await stored(id);
  const reply = await post(id, mode === 'run' ? 'run' : 'schedule/enable', { revision });
  expect(await stored(id)).toEqual(before);
  expect(mockQueue.add).not.toHaveBeenCalled();
  return reply;
}

const STATUS = (failure: Failure, mode: 'run' | 'enable') =>
  failure.status?.[mode] ?? (failure.code === 'DEFINITION_NOT_FOUND' ? 404 : 409);
const names = Object.keys(failures);
const modes = ['run', 'enable'] as const;
const appliesTo = (mode: 'run' | 'enable') => names.filter(name => mode === 'enable' || !failures[name]!.enableOnly);

describe('each refusal, and the order between them', () => {
  const single = modes.flatMap(mode => appliesTo(mode).map(name => [mode, name] as const));
  it.each(single)('%s: %s answers its status and code, echoes nothing and enqueues nothing', async (mode, name) => {
    const failure = failures[name]!;
    const status = STATUS(failure, mode);
    const reply = await refused(mode, [name]);
    expect([reply.status, reply.body]).toEqual([status, { success: false,
      error: { 400: 'Bad Request', 404: 'Not Found', 409: 'Conflict', 503: 'Service Unavailable' }[status],
      code: failure.code, message: expect.any(String) }]);
    expect(JSON.stringify(reply.body)).not.toMatch(/example\.test|8\.8\.|10\.1\.2|fake-planted-secret|hostname/);
  });

  // A missing and an unsupported schedule cannot both hold; each is paired with what follows instead.
  const pairs = modes.flatMap(mode => {
    const list = appliesTo(mode);
    return list.slice(0, -1).map((first, index) => {
      const second = first === 'scheduleMissing' ? 'scheduleLimit' : list[index + 1]!;
      return [mode, first, second] as const;
    });
  });
  it.each(pairs)('%s: %s wins over %s', async (mode, first, second) => {
    const reply = await refused(mode, [first, second]);
    expect([reply.status, reply.body.code]).toEqual([STATUS(failures[first]!, mode), failures[first]!.code]);
  });

  it('does not ask for the scheduler switch on a manual run', async () => {
    await switchOn();
    delete process.env['DISCOVERY_SCHEDULER_ENABLED'];
    const id = await seed({ schedule: null });
    const reply = await post(id, 'run', { revision: (await detail(id)).revision });
    expect([reply.status, reply.body]).toEqual([503, CUTOVER]);
  });

  it.each(['TRUE', '1', 'yes', 'false', ''])('treats %j as off for both deployment switches', async value => {
    await switchOn();
    const id = await seed();
    const revision = (await detail(id)).revision;
    process.env['DISCOVERY_EXECUTION_ENABLED'] = value;
    expect((await post(id, 'run', { revision })).body.code).toBe('DISCOVERY_DISABLED');
    process.env['DISCOVERY_EXECUTION_ENABLED'] = 'true';
    process.env['DISCOVERY_SCHEDULER_ENABLED'] = value;
    expect((await post(id, 'schedule/enable', { revision })).body.code).toBe('SCHEDULER_DISABLED');
  });

  it.each(['', 'not-an-address', '8.8.8.8,', '8.8.8.0/33', '9.9.9.0/24,nmap', '10.0.0.0/8/8', 'fe80::1%eth0'])(
    'treats the excluded list %j as unconfigured', async value => {
      await switchOn();
      const id = await seed();
      process.env['DISCOVERY_EXCLUDED_CIDRS'] = value;
      expect((await post(id, 'run', { revision: (await detail(id)).revision })).body.code).toBe('EXCLUSIONS_UNCONFIGURED');
    });

  it('is off for an organization without a switch row, and for an unreadable switch', async () => {
    const id = await seed();
    const revision = (await detail(id)).revision;
    expect((await post(id, 'run', { revision })).body.code).toBe('ORGANIZATION_DISABLED');
    await switchOn();
    mockState.switchUnreadable = true;
    expect((await post(id, 'run', { revision })).body.code).toBe('ORGANIZATION_DISABLED');
  });

  it("ignores another organization's switch", async () => {
    await switchOn(ORG_B);
    const id = await seed();
    const reply = await post(id, 'run', { revision: (await detail(id)).revision });
    expect(reply.body.code).toBe('ORGANIZATION_DISABLED');
  });

  it('answers JOURNAL_UNAVAILABLE when the journal schema is not ready, and any earlier refusal first', async () => {
    await switchOn();
    const id = await seed();
    const revision = (await detail(id)).revision;
    mockState.journalReady = false;
    for (const action of ['run', 'schedule/enable'] as const) {
      const reply = await post(id, action, { revision });
      expect([reply.status, reply.body.code]).toEqual([503, 'JOURNAL_UNAVAILABLE']);
    }
    expect((await post(id, 'run', { revision: 'stale' })).body.code).toBe('DEFINITION_CHANGED');
    expect(mockQueue.add).not.toHaveBeenCalled();
  });

  it.each([
    ['a credential id', { credential_id: CRED_1 }], ['a credential set', { credential_set_id: CRED_2 }],
  ])('refuses %s', async (_name, over) => {
    await switchOn();
    const id = await seed(over);
    expect((await post(id, 'run', { revision: (await detail(id)).revision })).body.code).toBe('CREDENTIAL_RUNS_UNAVAILABLE');
  });

  it.each(['aggressive', 'osDetection', 'serviceDetection', 'fullPortScan', 'portScan'])(
    'refuses the scan option %s when true and accepts it false', async option => {
      await switchOn();
      for (const [value, code] of [[true, 'SCAN_MODE_UNSUPPORTED'], [false, undefined]] as const) {
        const id = await seed({ config: { targets: ['8.8.8.8'], scanOptions: { [option]: value } } });
        expect((await post(id, 'run', { revision: (await detail(id)).revision })).body.code).toBe(code);
      }
    });

  it.each([
    ['a private DNS answer', ['private.example.test']],
    ['one private answer among public ones', ['mixed.example.test']],
    ['an excluded DNS answer', ['excluded.example.test']],
    ['a name that does not resolve', ['missing.example.test']],
    ['a second target that fails', ['8.8.8.8', 'private.example.test']],
    ['a stored blocked literal', ['10.0.0.5']],
    ['a stored excluded literal', ['9.9.9.9']],
    ['a stored range around an excluded one', ['9.9.8.0/23']],
    ['no target', []],
  ])('refuses %s at run (400) and at enable (409)', async (_name, targets) => {
    await switchOn();
    const id = await seed({ config: { targets } });
    const revision = (await detail(id)).revision;
    const replies = [await post(id, 'run', { revision }), await post(id, 'schedule/enable', { revision })];
    expect(replies.map(reply => [reply.status, reply.body.code]))
      .toEqual([[400, 'TARGET_REFUSED'], [409, 'TARGET_REFUSED']]);
  });

  it.each([
    ['6 fields', '0 0 * * * *'], ['4 fields', '0 * * *'], ['a wildcard minute', '* * * * *'],
    ['a minute list', '0,30 * * * *'], ['a minute step', '*/15 * * * *'], ['a minute range', '0-5 * * * *'],
    ['minute 60', '60 * * * *'], ['hour 24', '0 24 * * *'], ['day 0', '0 0 0 * *'], ['day 32', '0 0 32 * *'],
    ['month 13', '0 0 * 13 *'], ['weekday 8', '0 0 * * 8'], ['a reversed range', '0 5-2 * * *'],
    ['step 0', '0 */0 * * *'], ['a step above the bound', '0 */24 * * *'], ['a name', '0 0 * * mon'],
    ['an empty list part', '0 1,,2 * * *'],
  ])('refuses %s at enable as SCHEDULE_UNSUPPORTED', async (_name, schedule) => {
    await switchOn();
    const id = await seed({ schedule });
    const reply = await post(id, 'schedule/enable', { revision: (await detail(id)).revision });
    expect([reply.status, reply.body.code]).toEqual([409, 'SCHEDULE_UNSUPPORTED']);
  });

  it.each(['0 * * * *', '59 23 31 12 7', '15 */6 1-15 1,6 1-5', '05 0-23/2 */10 * 0'])(
    'accepts the hourly schedule %j', async schedule => {
      await switchOn();
      const id = await seed({ schedule });
      const reply = await post(id, 'schedule/enable', { revision: (await detail(id)).revision });
      expect([reply.status, reply.body]).toEqual([503, CUTOVER]);
    });

  it("counts only this organization's other approved definitions against the schedule limit", async () => {
    await switchOn();
    await approveOthers(4)();
    for (let index = 0; index < 5; index++) await seed({ schedule_enabled: true, organization_id: ORG_B });
    const id = await seed({ schedule_enabled: true }); // itself approved: not one of the others
    const revision = (await detail(id)).revision;
    expect((await post(id, 'schedule/enable', { revision })).body).toEqual(CUTOVER);
    await approveOthers(1)();
    expect((await post(id, 'schedule/enable', { revision })).body.code).toBe('SCHEDULE_LIMIT');
    expect((await post(id, 'run', { revision })).body).toEqual(CUTOVER);
  });

  it('asks for the revision: a request without a body is DEFINITION_CHANGED', async () => {
    await switchOn();
    const id = await seed();
    const reply = await post(id, 'run');
    expect([reply.status, reply.body.code]).toEqual([409, 'DEFINITION_CHANGED']);
  });
});

const writable = (over: Record<string, unknown> = {}) => ({
  name: `definition-${randomUUID()}`, provider: 'nmap', method: 'agentless', config: { targets: ['8.8.8.8'] }, ...over,
});
const create = (body: object) => request(app).post('/definitions').set(as('platform')).send(body);
const update = (id: string, body: object) => request(app).put(`/definitions/${id}`).set(as('platform')).send(body);

describe('revision', () => {
  it('is on every definition response of a safe row and the same on each read', async () => {
    const created = await create(writable({ schedule: '0 * * * *' }));
    expect(created.status).toBe(201);
    const { id, revision } = created.body.data;
    expect(revision).toMatch(/^[0-9a-f]{64}$/);
    const list = (await request(app).get('/definitions').set(as('viewer'))).body.data;
    const renamed = await update(id, { name: 'renamed' });
    const disabled = await post(id, 'schedule/disable');
    expect([(await detail(id, 'viewer')).revision, list[0].revision, renamed.body.data.revision, disabled.body.data.revision])
      .toEqual(Array(4).fill(revision));
  });

  it('is absent for an unsafe row, and a change to only its stored secret shows nowhere', async () => {
    const id = await seed({ config: { targets: ['8.8.8.8'], credentials: { password: 'fake-secret-one' } } });
    const read = async () => {
      const list = (await request(app).get('/definitions').set(as('viewer'))).body.data;
      return [await detail(id, 'viewer'), list[0]].map(({ updated_at: _updated, ...rest }) => rest);
    };
    const before = await read();
    expect(before.map(row => 'revision' in row)).toEqual([false, false]);
    await query('UPDATE discovery_definitions SET config = $1 WHERE id = $2',
      [JSON.stringify({ targets: ['8.8.8.8'], credentials: { password: 'fake-secret-two' } }), id]);
    expect(await read()).toEqual(before);
    const disabled = await post(id, 'schedule/disable');
    expect(disabled.body.data).not.toHaveProperty('revision');
  });

  it.each([
    ['provider', "provider = 'snmp'"], ['method', "method = 'agent'"],
    ['credential_id', `credential_id = '${CRED_1}'`], ['credential_set_id', `credential_set_id = '${CRED_2}'`],
    ['config', `config = '{"targets":["8.8.4.4"]}'`], ['field_mappings', `field_mappings = '{"name":"x"}'`],
    ['schedule', "schedule = '5 * * * *'"], ['is_active', 'is_active = false'],
  ])('covers %s: a change makes the earlier revision stale', async (_field, assignment) => {
    await switchOn();
    const id = await seed();
    const { revision } = await detail(id);
    await query(`UPDATE discovery_definitions SET ${assignment} WHERE id = $1`, [id]);
    expect((await detail(id)).revision).not.toBe(revision);
    expect((await post(id, 'run', { revision })).body.code).toBe('DEFINITION_CHANGED');
  });

  it('does not depend on key order', async () => {
    const first = await seed({ config: { targets: ['8.8.8.8'], scanOptions: { osDetection: false, portScan: false } } });
    const second = await seed({ config: { scanOptions: { portScan: false, osDetection: false }, targets: ['8.8.8.8'] } });
    expect((await detail(first)).revision).toBe((await detail(second)).revision);
  });
});

describe('approval', () => {
  it.each([
    ['config', {}, { config: { targets: ['8.8.4.4'] } }],
    ['method', {}, { method: 'agent' }],
    ['field_mappings', {}, { field_mappings: { name: 'hostname' } }],
    ['schedule', {}, { schedule: '5 * * * *' }],
    ['a cleared schedule', {}, { schedule: null }],
    ['deactivation', {}, { is_active: false }],
    ['provider and credential_id', {}, { provider: 'ssh', credential_id: CRED_1 }],
    ['credential_id', { provider: 'ssh', credential_id: CRED_1 }, { credential_id: CRED_2 }],
  ])('is cleared by a change of %s', async (_field, over, changes) => {
    const id = await seed({ ...over, schedule_enabled: true });
    expect((await update(id, changes)).status).toBe(200);
    expect(await approval(id)).toEqual(CLEARED);
  });

  it.each([
    ['a name', { name: 'renamed' }], ['tags', { tags: ['edge'] }], ['a description', { description: 'notes' }],
    ['the same config, schedule and state', { config: { targets: ['public.example.test'] }, schedule: '0 * * * *', is_active: true }],
  ])('is kept by a change of %s only', async (_field, changes) => {
    const id = await seed({ schedule_enabled: true });
    expect((await update(id, changes)).status).toBe(200);
    expect(await approval(id)).toEqual(APPROVED);
  });

  it('survives a refused update', async () => {
    const id = await seed({ schedule_enabled: true });
    expect((await update(id, { config: { targets: ['10.0.0.1'] } })).status).toBe(400);
    expect(await approval(id)).toEqual(APPROVED);
  });
});

describe('disable', () => {
  it('stops an unsafe definition with every switch off and no audit chain, and records the stop', async () => {
    for (const name of ['DISCOVERY_EXECUTION_ENABLED', 'DISCOVERY_SCHEDULER_ENABLED', 'DISCOVERY_EXCLUDED_CIDRS']) {
      delete process.env[name];
    }
    mockState.chainReady = false;
    mockState.journalReady = false;
    const unsafe = { targets: ['8.8.8.8'], credentials: { password: 'fake-planted-secret' } };
    const id = await seed({ config: unsafe, schedule_enabled: true });
    const reply = await post(id, 'schedule/disable');
    expect([reply.status, reply.body.success]).toEqual([200, true]);
    expect(JSON.stringify(reply.body)).not.toContain('fake-planted-secret');
    expect(await approval(id)).toEqual(CLEARED);
    const row = await stored(id);
    expect([row['is_active'], row['config']]).toEqual([true, unsafe]);
    expect(await outbox()).toEqual([
      { actor: 'platform', organization_id: ORG_A, action: 'schedule.disable', entity_id: id }]);
  });

  it('leaves the approval in place when the stop cannot be recorded', async () => {
    const id = await seed({ schedule_enabled: true });
    await send('exec', 'ALTER TABLE discovery_audit_outbox RENAME TO discovery_audit_outbox_away');
    try {
      expect((await post(id, 'schedule/disable')).status).toBe(500);
    } finally {
      await send('exec', 'ALTER TABLE discovery_audit_outbox_away RENAME TO discovery_audit_outbox');
    }
    expect(await approval(id)).toEqual(APPROVED);
  });
});

describe('targets at write', () => {
  const INVALID = { success: false, error: 'Bad Request', message: 'Invalid discovery scan configuration' };

  it.each([
    ['one range over the cap', { targets: ['8.8.0.0/21'] }],
    ['a range string over the cap', { range: '8.8.0.0/21' }],
    ['a total over the cap', { targets: ['8.8.0.0/22', '8.8.4.4'] }],
    ['a private literal', { targets: ['10.0.0.1'] }],
    ['a private range', { targets: ['192.168.0.0/24'] }],
    ['a platform name', { targets: ['redis'] }],
    ['an internal name', { targets: ['vault.corp.internal'] }],
    ['an excluded literal', { targets: ['9.9.9.9'] }],
    ['a range overlapping an excluded one', { targets: ['9.9.8.0/23'] }],
    ['an excluded IPv6 literal', { targets: ['2620:fe::fe'] }],
  ])('refuses %s on create and update, without a DNS lookup', async (_name, refusedConfig) => {
    const id = await seed();
    const before = await stored(id);
    for (const reply of [await create(writable({ config: refusedConfig })), await update(id, { config: refusedConfig })]) {
      expect([reply.status, reply.body]).toEqual([400, INVALID]);
    }
    expect(await stored(id)).toEqual(before);
    expect((await query('SELECT count(*)::int AS n FROM discovery_definitions')).rows[0]!['n']).toBe(1);
    expect(dns).not.toHaveBeenCalled();
  });

  it('accepts exactly 1024 addresses and a public name without a lookup', async () => {
    const reply = await create(writable({ config: { targets: ['8.8.0.0/23', '8.8.2.0/24', '8.8.3.0/24'] } }));
    expect(reply.status).toBe(201);
    expect((await create(writable({ config: { targets: ['private.example.test'] } }))).status).toBe(201);
    expect(dns).not.toHaveBeenCalled();
  });

  it('does not refuse a save while the excluded list is invalid', async () => {
    process.env['DISCOVERY_EXCLUDED_CIDRS'] = '9.9.9.0/24,nonsense';
    expect((await create(writable({ config: { targets: ['9.9.9.9'] } }))).status).toBe(201);
  });

  it('keeps a stored 2048-address definition readable, renameable, narrowable and deletable', async () => {
    const wide = { targets: ['8.8.0.0/21'] };
    const id = await seed({ config: wide });
    expect((await detail(id)).config).toEqual(wide);
    expect((await update(id, { name: 'still-editable' })).status).toBe(200);
    expect((await update(id, { config: wide })).status).toBe(400);
    expect((await update(id, { config: { targets: ['8.8.0.0/24'] } })).status).toBe(200);
    await query('UPDATE discovery_definitions SET config = $1 WHERE id = $2', [JSON.stringify(wide), id]);
    expect((await request(app).delete(`/definitions/${id}`).set(as('platform'))).status).toBe(204);
  });
});
