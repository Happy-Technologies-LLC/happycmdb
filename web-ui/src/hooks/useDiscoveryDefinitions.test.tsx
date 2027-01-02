// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
//
// HAP-4349: the API refuses a run or a schedule enable without the revision of the definition the caller saw. The real
// hook and service run; only the axios transport is replaced.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';

const { apiClient } = vi.hoisted(() => ({
  apiClient: {
    post: vi.fn(),
    get: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
  },
}));

vi.mock('axios', () => ({ default: { create: vi.fn(() => apiClient) } }));

import { ToastProvider } from '../contexts/ToastContext';
import { useDiscoveryDefinitions } from './useDiscoveryDefinitions';

const renderDefinitions = async () => {
  const hook = renderHook(() => useDiscoveryDefinitions(), { wrapper: ToastProvider });
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  return hook.result;
};

describe('useDiscoveryDefinitions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiClient.get.mockResolvedValue({ data: { data: [] } });
    apiClient.post.mockResolvedValue({ data: { data: { job_id: 'job-1' } } });
  });
  afterEach(cleanup);

  it('sends the revision on run', async () => {
    const result = await renderDefinitions();

    await act(async () => {
      expect(await result.current.runDefinition('d-1', 'revision-1')).toBe('job-1');
    });

    expect(apiClient.post).toHaveBeenCalledWith('/discovery/definitions/d-1/run', { revision: 'revision-1' });
  });

  it('sends the revision on schedule enable', async () => {
    const result = await renderDefinitions();

    await act(async () => {
      await result.current.enableSchedule('d-1', 'revision-2');
    });

    expect(apiClient.post).toHaveBeenCalledWith('/discovery/definitions/d-1/schedule/enable', { revision: 'revision-2' });
  });
});
