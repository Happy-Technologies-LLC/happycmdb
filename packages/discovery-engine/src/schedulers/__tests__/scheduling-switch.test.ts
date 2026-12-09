// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-546: the default-off switch for scheduled discovery. Only the queue manager, logger and
// database are mocked; the real DiscoveryScheduler and SchedulerSyncService run.
const mockEvents: string[] = [];
const mockRepeatables: Array<{ queue: string; name: string; data: Record<string, unknown> }> = [];
const mockGetQueueManager = jest.fn();
const mockQuery = jest.fn();
const mockSeed = jest.fn();
const mockRows = [
  { id: 'd1', organization_id: 'org-a', provider: 'nmap', config: { targets: ['192.0.2.1'] }, schedule: '0 3 * * *', is_active: true },
];

jest.mock('@cmdb/common', () => {
  const { getDiscoveryQueueNames, QUEUE_NAMES } = jest.requireActual('@cmdb/common/queues/queue-config');
  return {
    ...jest.requireActual('@cmdb/common/utils/discovery-scan-config'),
    getDiscoveryQueueNames, QUEUE_NAMES,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
    getQueueManager: (...args: unknown[]) => mockGetQueueManager(...args),
  };
});
jest.mock('@cmdb/database', () => ({
  getPostgresClient: () => ({ pool: { query: (...args: unknown[]) => mockQuery(...args) } }),
  getScheduleConfigStore: () => ({ seedIfAbsent: (...args: unknown[]) => mockSeed(...args) }),
}));

// The scheduler and sync service are process singletons: load a fresh module graph per test.
let startDiscoverySchedulingIfEnabled: typeof import('../scheduling-switch').startDiscoverySchedulingIfEnabled;
let DISCOVERY_SCHEDULER_ENV: string;
let getSchedulerSyncService: typeof import('../scheduler-sync.service').getSchedulerSyncService;

beforeEach(() => {
  jest.resetModules();
  ({ startDiscoverySchedulingIfEnabled, DISCOVERY_SCHEDULER_ENV } = require('../scheduling-switch'));
  ({ getSchedulerSyncService } = require('../scheduler-sync.service'));
  mockEvents.length = 0;
  mockRepeatables.length = 0;
  mockGetQueueManager.mockReset().mockImplementation(() => ({
    addRepeatableJob: async (queue: string, name: string, data: Record<string, unknown>) => {
      mockRepeatables.push({ queue, name, data });
    },
    getQueue: () => ({
      getRepeatableJobs: async () => mockRepeatables.map(({ name }) => ({ name, key: `key:${name}` })),
      removeRepeatableByKey: async () => true,
    }),
  }));
  mockSeed.mockReset().mockImplementation(async (_kind: string, _provider: string, seed: unknown) => {
    mockEvents.push('scheduler-start');
    return seed;
  });
  mockQuery.mockReset().mockImplementation(async (sql: string) => {
    mockEvents.push(sql.includes('MAX(updated_at)') ? 'sync-query' : 'definitions-query');
    return sql.includes('MAX(updated_at)') ? { rows: [{ last_updated: new Date(0) }] } : { rows: mockRows };
  });
});

afterEach(async () => { await getSchedulerSyncService().stop(); });

it.each([undefined, '', 'false', '1', 'TRUE', 'yes'])('env %p arms nothing', async (value) => {
  await expect(startDiscoverySchedulingIfEnabled({ [DISCOVERY_SCHEDULER_ENV]: value })).resolves.toBe(false);
  expect(mockGetQueueManager).not.toHaveBeenCalled();
  expect(mockRepeatables).toEqual([]);
  expect(mockSeed).not.toHaveBeenCalled();
  expect(mockQuery).not.toHaveBeenCalled();
});

it('true starts the scheduler before the sync service and enqueues one definition repeatable in the single job-data shape', async () => {
  await expect(startDiscoverySchedulingIfEnabled({ [DISCOVERY_SCHEDULER_ENV]: 'true' })).resolves.toBe(true);
  expect(mockEvents.indexOf('scheduler-start')).toBeGreaterThanOrEqual(0);
  expect(mockEvents.indexOf('scheduler-start')).toBeLessThan(mockEvents.indexOf('sync-query'));
  const definitionJobs = mockRepeatables.filter(({ name }) => name.startsWith('discovery-definition-'));
  expect(definitionJobs.map(({ name }) => name)).toEqual(['discovery-definition-d1']);
  expect(Object.keys(definitionJobs[0].data).sort())
    .toEqual(['config', 'definition_id', 'organizationId', 'provider', 'triggered_by']);
});

it('a failing scheduler start rejects, so startup fails closed', async () => {
  mockSeed.mockRejectedValue(new Error('store unavailable'));
  await expect(startDiscoverySchedulingIfEnabled({ [DISCOVERY_SCHEDULER_ENV]: 'true' })).rejects.toThrow('store unavailable');
  expect(mockEvents).not.toContain('sync-query');
});
