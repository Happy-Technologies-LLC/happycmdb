// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { aiPatternService, type AIPattern } from '@/services/ai-pattern.service';
import { ToastProvider } from '@/contexts/ToastContext';
import { EMPTY_VALUE } from '@/lib/dashboardValue';
import { PatternLibrary } from './PatternLibrary';

vi.mock('@/hooks/useWebSocket', () => ({ useWebSocket: () => ({}) }));
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => true }));

const pattern = (overrides: Partial<AIPattern> = {}): AIPattern => ({
  patternId: 'pat-1',
  name: 'Nginx Reverse Proxy',
  category: 'web',
  detectionCode: '',
  discoveryCode: '',
  author: 'compiler',
  confidenceScore: 0.9,
  status: 'draft',
  isActive: false,
  createdAt: '2026-10-01T00:00:00Z',
  updatedAt: '2026-10-01T00:00:00Z',
  usageCount: 10,
  successCount: 8,
  failureCount: 2,
  avgExecutionTimeMs: 120,
  ...overrides,
});

const serve = (patterns: AIPattern[]) => vi.mocked(aiPatternService.listPatterns).mockResolvedValue(patterns);
/** Renders the view with the real hook and lets every read that can answer, answer. */
const mount = () =>
  act(async () => {
    render(
      <ToastProvider>
        <PatternLibrary />
      </ToastProvider>,
    );
  });

beforeEach(() => {
  vi.spyOn(aiPatternService, 'listPatterns').mockResolvedValue([pattern()]);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('PatternLibrary states', () => {
  it('says what is loading while the patterns load, and shows no table', async () => {
    vi.mocked(aiPatternService.listPatterns).mockReturnValue(new Promise(() => {}));
    await mount();
    expect(screen.getByRole('status')).toHaveTextContent('Loading patterns');
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('shows the empty message with its filters named for a screen reader when there are no patterns', async () => {
    serve([]);
    await mount();
    expect(screen.getByRole('textbox', { name: 'Search patterns' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Filter by status' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Filter by category' })).toBeInTheDocument();
    expect(screen.getByText('No patterns found')).toBeInTheDocument();
    expect(screen.queryByText(/Could not load/)).toBeNull();
  });

  it('shows a failed load with its reason and a retry that reloads, not an empty table', async () => {
    vi.mocked(aiPatternService.listPatterns).mockRejectedValue(new Error('Failed to load patterns: upstream down'));
    const user = userEvent.setup();
    await mount();
    expect(screen.getByText('Could not load patterns')).toBeInTheDocument();
    expect(screen.getByText('Failed to load patterns: upstream down')).toBeInTheDocument();
    expect(screen.queryByText('No patterns found')).toBeNull();
    expect(aiPatternService.listPatterns).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(aiPatternService.listPatterns).toHaveBeenCalledTimes(2);
  });
});

describe('PatternLibrary figures', () => {
  const rowOf = () => screen.getByText('Nginx Reverse Proxy').closest('tr') as HTMLElement;

  it('reads a pattern with no timing as unavailable, not 0ms, and a real 0ms as 0ms', async () => {
    serve([pattern({ avgExecutionTimeMs: undefined })]);
    await mount();
    expect(within(rowOf()).queryByText('0ms')).toBeNull();
    expect(within(rowOf()).getByText(EMPTY_VALUE)).toBeInTheDocument();

    cleanup();
    serve([pattern({ avgExecutionTimeMs: 0 })]);
    await mount();
    expect(within(rowOf()).getByText('0ms')).toBeInTheDocument();
    expect(within(rowOf()).queryByText(EMPTY_VALUE)).toBeNull();
  });

  it('reads a never-used pattern success rate as unavailable, not 0%', async () => {
    serve([pattern({ usageCount: 0, successCount: 0, failureCount: 0, avgExecutionTimeMs: 50 })]);
    await mount();
    expect(within(rowOf()).queryByText('0%')).toBeNull();
    expect(within(rowOf()).getByText(EMPTY_VALUE)).toBeInTheDocument();
  });
});
