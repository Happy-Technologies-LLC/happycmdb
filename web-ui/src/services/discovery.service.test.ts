// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { request, apiClient } = vi.hoisted(() => {
  const request = {
    post: vi.fn(),
    get: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  };
  const apiClient = {
    ...request,
    interceptors: {
      request: { use: vi.fn() },
      response: { use: vi.fn() },
    },
  };
  return { request, apiClient };
});

vi.mock('axios', () => ({
  default: { create: vi.fn(() => apiClient) },
}));

import { discoveryService } from './discovery.service';

describe('discoveryService', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lists discovery jobs via the canonical /jobs/discovery endpoint', async () => {
    request.get.mockResolvedValue({
      data: { data: [], pagination: { total: 0, page: 1, limit: 10, totalPages: 0 } },
    });

    await discoveryService.getJobs({ provider: 'nmap' });

    expect(request.get).toHaveBeenCalledWith('/jobs/discovery?provider=nmap', { sideRead: true });
  });

  const agentDefinition = {
    name: 'lab scan',
    description: '',
    provider: 'nmap' as const,
    method: 'agent' as const,
    agentId: 'agent-a1',
    config: { targets: ['8.8.8.8'] },
    field_mappings: { name: 'Name' },
    active: true,
  };
  const sentFields = {
    name: 'lab scan',
    description: '',
    provider: 'nmap',
    method: 'agent',
    agent_id: 'agent-a1',
    config: { targets: ['8.8.8.8'] },
    field_mappings: { name: 'Name' },
    is_active: true,
  };
  const row = { id: 'def-1', method: 'agent', agent_id: 'agent-a1', is_active: true, schedule: null };

  it('sends the method and agent, and no cron, when it creates a definition with the schedule off', async () => {
    request.post.mockResolvedValue({ data: { data: row } });

    await discoveryService.createDefinition({ ...agentDefinition, schedule: { enabled: false } });

    expect(request.post).toHaveBeenCalledWith('/discovery/definitions', sentFields);
  });

  it('sends schedule null when an edit turns the schedule off, and the cron when it is on', async () => {
    request.put.mockResolvedValue({ data: { data: row } });

    await discoveryService.updateDefinition('def-1', { ...agentDefinition, schedule: { enabled: false } });
    await discoveryService.updateDefinition('def-1', {
      ...agentDefinition,
      schedule: { enabled: true, cronExpression: '0 2 * * *' },
    });

    expect(request.put.mock.calls).toEqual([
      ['/discovery/definitions/def-1', { ...sentFields, schedule: null }],
      ['/discovery/definitions/def-1', { ...sentFields, schedule: '0 2 * * *' }],
    ]);
  });

  it('maps agent_id back to agentId on the create, get, list and update answers', async () => {
    request.post.mockResolvedValue({ data: { data: row } });
    request.put.mockResolvedValue({ data: { data: row } });
    request.get.mockResolvedValueOnce({ data: { data: row } });
    request.get.mockResolvedValueOnce({ data: { data: [row] } });

    const answers = [
      await discoveryService.createDefinition({ ...agentDefinition, schedule: { enabled: false } }),
      await discoveryService.getDefinition('def-1'),
      (await discoveryService.listDefinitions())[0],
      await discoveryService.updateDefinition('def-1', { name: 'lab scan' }),
    ];

    expect(answers.map(({ method, agentId }) => [method, agentId])).toEqual(Array(4).fill(['agent', 'agent-a1']));
  });

  it.each([
    ['running', 'active'],
    ['pending', 'pending'],
    ['completed', 'completed'],
    ['failed', 'failed'],
  ] as const)('asks the server for %s jobs as status=%s', async (status, sent) => {
    request.get.mockResolvedValue({ data: { data: [], pagination: { total: 0, page: 1, limit: 10, totalPages: 0 } } });

    await discoveryService.getJobs({ status });

    expect(request.get).toHaveBeenCalledWith(`/jobs/discovery?status=${sent}`, { sideRead: true });
  });

  it('keeps the CI count each listed job reports, a 0 included, and leaves a null one unknown', async () => {
    const job = { provider: 'nmap', status: 'completed', createdAt: 1000 };
    request.get.mockResolvedValue({
      data: {
        data: [412, 0, null].map((discoveredCIs, id) => ({ ...job, id: String(id), discoveredCIs })),
        pagination: { total: 3, page: 1, limit: 10, totalPages: 1 },
      },
    });

    const { jobs } = await discoveryService.getJobs();

    expect(jobs.map((listed) => listed.discoveredCIs)).toEqual([412, 0, undefined]);
  });

  it('leaves the discovered count unknown, never 0, when the answer does not report it', async () => {
    const job = { id: 'job-1', provider: 'nmap', status: 'completed', createdAt: 1000, timestamp: 1000 };
    request.get.mockResolvedValueOnce({ data: { data: [job], pagination: { total: 1 } } });
    request.get.mockResolvedValueOnce({ data: { data: job } });

    const { jobs } = await discoveryService.getJobs();
    expect(jobs[0].discoveredCIs).toBeUndefined();
    expect((await discoveryService.getJob('job-1')).discoveredCIs).toBeUndefined();
  });

  it('gets a job by id via the dedicated legacy discovery API, needing no queue name', async () => {
    request.get.mockResolvedValue({
      data: {
        data: {
          id: 'job-1',
          provider: 'nmap',
          status: 'completed',
          progress: 100,
          summary: { discoveredCIs: 5 },
          timestamp: 1000,
          processedOn: 1100,
          finishedOn: 1500,
        },
      },
    });

    const job = await discoveryService.getJob('job-1');

    expect(request.get).toHaveBeenCalledWith('/discovery/jobs/job-1');
    expect(job).toMatchObject({
      id: 'job-1',
      provider: 'nmap',
      status: 'completed',
      discoveredCIs: 5,
    });
  });

  it('derives numeric result counts only from the allowlisted summary, never worker returnvalue', async () => {
    request.get.mockResolvedValue({
      data: {
        data: {
          id: 'job-1',
          provider: 'nmap',
          status: 'completed',
          progress: 100,
          summary: { discoveredCIs: 7 },
          timestamp: 1000,
          processedOn: 1100,
          finishedOn: 1500,
        },
      },
    });

    const result = await discoveryService.getJobResult('job-1');

    expect(request.get).toHaveBeenCalledWith('/discovery/jobs/job-1');
    expect(result).toEqual({
      jobId: 'job-1',
      provider: 'nmap',
      status: 'completed',
      discoveredCIs: [],
      totalCount: 7,
      successCount: 7,
      failureCount: 0,
      duration: 400,
    });
  });

  it('shows only fixed failure metadata and refuses to invent an unavailable result count', async () => {
    request.get.mockResolvedValue({ data: { data: {
      id: 'failed-job', provider: 'nmap', status: 'failed',
      failureCode: 'DISCOVERY_JOB_FAILED', timestamp: 1000,
    } } });
    const job = await discoveryService.getJob('failed-job');
    expect(job.error).toBe('DISCOVERY_JOB_FAILED');
    await expect(discoveryService.getJobResult('failed-job'))
      .rejects.toThrow('Discovery job result summary unavailable');
  });

  it('retries a job on the canonical per-provider queue route, never a route derived from the job id alone', async () => {
    request.post.mockResolvedValue({ data: {} });

    await discoveryService.retryJob('job-1', 'ssh');

    expect(request.post).toHaveBeenCalledWith('/jobs/discovery-ssh/job-1/retry');
  });

  it('cancels a job via the dedicated legacy discovery API, needing no queue name', async () => {
    request.delete.mockResolvedValue({ data: {} });

    await discoveryService.cancelJob('job-1');

    expect(request.delete).toHaveBeenCalledWith('/discovery/jobs/job-1');
  });

  it('sends the definition revision on run and schedule enable', async () => {
    request.post.mockResolvedValue({ data: { data: { job_id: 'job-1' } } });

    await discoveryService.runDefinition('d-1', 'revision-1');
    await discoveryService.enableSchedule('d-1', 'revision-2');

    expect(request.post.mock.calls).toEqual([
      ['/discovery/definitions/d-1/run', { revision: 'revision-1' }],
      ['/discovery/definitions/d-1/schedule/enable', { revision: 'revision-2' }],
    ]);
  });
});
