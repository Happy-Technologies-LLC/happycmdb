// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
//
// StrictMode runs every effect, cleans it up and runs it again: a hook must still apply its answers afterwards.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { ToastProvider } from '@/contexts/ToastContext';
import { aiPatternService, type AIPattern } from '@/services/ai-pattern.service';
import { discoveryService, type DiscoveryDefinition, type DiscoveryJob } from '@/services/discovery.service';
import { useAIPatterns } from './useAIPatterns';
import { useDiscoveryDefinitions } from './useDiscoveryDefinitions';
import { useDiscoveryJobs } from './useDiscoveryJobs';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// The option puts StrictMode at the root; nested inside a wrapper component it does not re-run the effects.
const options = { wrapper: ToastProvider, reactStrictMode: true };

describe('hooks under StrictMode', () => {
  it('useAIPatterns applies the patterns it loaded', async () => {
    const pattern = { patternId: 'p-1' } as AIPattern;
    vi.spyOn(aiPatternService, 'listPatterns').mockResolvedValue([pattern]);

    const { result } = renderHook(() => useAIPatterns(), options);

    await waitFor(() => expect(result.current.patterns).toEqual([pattern]));
    expect(result.current.loading).toBe(false);
  });

  it('useDiscoveryDefinitions applies the definitions it loaded', async () => {
    const definition = { id: 'd-1' } as DiscoveryDefinition;
    vi.spyOn(discoveryService, 'listDefinitions').mockResolvedValue([definition]);

    const { result } = renderHook(() => useDiscoveryDefinitions(), options);

    await waitFor(() => expect(result.current.definitions).toEqual([definition]));
    expect(result.current.loading).toBe(false);
  });

  it('useDiscoveryJobs applies the jobs it loaded', async () => {
    const job = { id: 'j-1', status: 'completed' } as DiscoveryJob;
    vi.spyOn(discoveryService, 'getJobs').mockResolvedValue({ jobs: [job], total: 1, page: 1, totalPages: 1 });

    const { result } = renderHook(() => useDiscoveryJobs(), options);

    await waitFor(() => expect(result.current.jobs).toEqual([job]));
    expect(result.current.loading).toBe(false);
  });
});
