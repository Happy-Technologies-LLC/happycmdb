// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-546: startServer arms scheduled discovery only when DISCOVERY_SCHEDULER_ENABLED=true, right after
// the orchestrator starts and before the AI syncs; a start failure stops startup. The real scheduling
// switch runs; only its scheduler and sync-service modules are replaced by start() recorders.
const order: string[] = [];
const c9Urls: unknown[] = [];
const pool = { marker: 'pool' };
let drainerStarts = 0;
let schedulerStart: () => Promise<void>;
let exit: jest.SpyInstance;

jest.mock('@cmdb/common', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('@cmdb/database', () => ({ getPostgresClient: () => ({ pool }), startJournalSweeper: jest.fn() }));
jest.mock('@cmdb/discovery-engine', () => ({
  getDiscoveryOrchestrator: () => ({ start: async () => { order.push('discovery'); } }),
  startDiscoverySchedulingIfEnabled: (...args: unknown[]) =>
    jest.requireActual('../../../discovery-engine/src/schedulers/scheduling-switch').startDiscoverySchedulingIfEnabled(...args),
  startAISyncC4: async () => { order.push('ai-sync-c4'); },
  startAISyncC6: async () => { order.push('ai-sync-c6'); },
  startAISyncC8: async () => { order.push('ai-sync-c8'); },
  startAISyncC9: async (url: unknown) => { order.push('ai-sync-c9'); c9Urls.push(url); },
}));
jest.mock('../../../discovery-engine/src/schedulers/discovery-scheduler', () => ({
  getDiscoveryScheduler: () => ({ start: () => schedulerStart() }),
}));
jest.mock('../../../discovery-engine/src/schedulers/scheduler-sync.service', () => ({
  getSchedulerSyncService: () => ({ start: async () => { order.push('sync-start'); } }),
}));
jest.mock('@cmdb/ai-ml-engine', () => ({ getAnomalyDetectionEngine: () => ({ loadConfiguration: async () => undefined }) }));
jest.mock('../services/discovery-audit-outbox', () => ({ startDiscoveryAuditDrainer: () => { drainerStarts++; } }));
jest.mock('../utils/connector-loader', () => ({ loadConnectorsAtStartup: async () => { order.push('connectors'); } }));
jest.mock('../services/websocket.service', () => ({ getWebSocketService: () => ({ initialize: jest.fn() }) }));
jest.mock('../graphql/server', () => ({ createGraphQLServer: async () => undefined }));
jest.mock('../rest/routes/ci.routes', () => ({}));
jest.mock('../rest/routes/discovery.routes', () => ({}));
jest.mock('../rest/routes/relationship.routes', () => ({}));
jest.mock('../rest/routes/reconciliation.routes', () => ({}));
jest.mock('../rest/controllers/ci.controller', () => ({}));
jest.mock('../rest/controllers/reconciliation.controller', () => ({}));
jest.mock('../rest/server', () => ({
  listenTargetFromEnv: () => ({ port: 0, host: '127.0.0.1' }),
  RestAPIServer: class {
    setupErrorHandling() {}
    getApp() { return {}; }
    start() { order.push('listen'); return {}; }
  },
}));
jest.mock('../db-role-guard', () => ({ checkDbRole: async () => { order.push('guard'); } }));

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const savedSwitch = process.env['DISCOVERY_SCHEDULER_ENABLED'];
const savedC9Url = process.env['HAPPYHIVE_C9_URL'];
const savedExecution = process.env['DISCOVERY_EXECUTION_ENABLED'];

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] }); // startServer arms an hourly interval
  order.length = 0;
  c9Urls.length = 0;
  drainerStarts = 0;
  schedulerStart = async () => { order.push('scheduler-start'); };
  exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  jest.resetModules();
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  if (savedSwitch === undefined) delete process.env['DISCOVERY_SCHEDULER_ENABLED'];
  else process.env['DISCOVERY_SCHEDULER_ENABLED'] = savedSwitch;
  if (savedC9Url === undefined) delete process.env['HAPPYHIVE_C9_URL'];
  else process.env['HAPPYHIVE_C9_URL'] = savedC9Url;
  if (savedExecution === undefined) delete process.env['DISCOVERY_EXECUTION_ENABLED'];
  else process.env['DISCOVERY_EXECUTION_ENABLED'] = savedExecution;
});

test('switch unset: startup completes and no scheduler or sync service starts', async () => {
  delete process.env['DISCOVERY_SCHEDULER_ENABLED'];
  jest.isolateModules(() => { require('../index'); });
  await settle();
  expect(order.slice(0, 4)).toEqual(['guard', 'connectors', 'listen', 'discovery']);
  expect(order).toContain('ai-sync-c6');
  expect(order).not.toContain('scheduler-start');
  expect(order).not.toContain('sync-start');
  expect(exit).not.toHaveBeenCalled();
});

test('switch true: the scheduler then the sync service start right after the orchestrator, before the AI syncs', async () => {
  process.env['DISCOVERY_SCHEDULER_ENABLED'] = 'true';
  process.env['HAPPYHIVE_C9_URL'] = 'http://test-hive.invalid';
  jest.isolateModules(() => { require('../index'); });
  await settle();
  expect(order).toEqual(['guard', 'connectors', 'listen', 'discovery', 'scheduler-start', 'sync-start', 'ai-sync-c4', 'ai-sync-c6', 'ai-sync-c8', 'ai-sync-c9']);
  expect(c9Urls).toEqual(['http://test-hive.invalid']);
  expect(exit).not.toHaveBeenCalled();
});

test('switch true and a failing scheduler start exits 1 before the AI syncs', async () => {
  process.env['DISCOVERY_SCHEDULER_ENABLED'] = 'true';
  schedulerStart = async () => { throw new Error('start failed'); };
  jest.isolateModules(() => { require('../index'); });
  await settle();
  expect(exit).toHaveBeenCalledWith(1);
  expect(order).toEqual(['guard', 'connectors', 'listen', 'discovery']);
});

// HAP-4349: a stop must reach the audit chain whether or not discovery is switched on.
it('starts the discovery audit outbox drainer once, with both discovery switches unset', async () => {
  delete process.env['DISCOVERY_EXECUTION_ENABLED'];
  delete process.env['DISCOVERY_SCHEDULER_ENABLED'];
  jest.isolateModules(() => { require('../index'); });
  await settle();
  expect(drainerStarts).toBe(1);
  expect(exit).not.toHaveBeenCalled();
});
