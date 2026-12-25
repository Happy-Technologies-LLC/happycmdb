// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { Fragment, StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { aiPatternService, type AIDiscoverySession } from '@/services/ai-pattern.service';
import { ToastProvider } from '@/contexts/ToastContext';
import { EMPTY_VALUE } from '@/lib/dashboardValue';
import { DiscoverySessionsView } from './DiscoverySessionsView';

const session = (overrides: Partial<AIDiscoverySession> = {}): AIDiscoverySession => ({
  sessionId: 'sess-1',
  targetHost: 'web.internal',
  targetPort: 443,
  status: 'completed',
  toolCalls: [],
  discoveredCIs: [],
  confidenceScore: 0.92,
  estimatedCost: 0.0123,
  startedAt: '2026-10-01T10:00:00Z',
  durationMs: 4200,
  aiModel: 'claude-sonnet-4',
  retryCount: 0,
  ...overrides,
});

const serve = (sessions: AIDiscoverySession[]) =>
  vi.mocked(aiPatternService.listSessions).mockResolvedValue(sessions);
/** Renders the view with the real hook and lets every read that can answer, answer. */
const mount = (Mode: typeof Fragment | typeof StrictMode = Fragment) =>
  act(async () => {
    render(
      <Mode>
        <ToastProvider>
          <DiscoverySessionsView />
        </ToastProvider>
      </Mode>,
    );
  });

beforeEach(() => {
  vi.spyOn(aiPatternService, 'listSessions').mockResolvedValue([session()]);
  vi.spyOn(aiPatternService, 'getCostAnalytics').mockResolvedValue(null as never);
  vi.spyOn(aiPatternService, 'getLearningStats').mockResolvedValue(null as never);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('DiscoverySessionsView states', () => {
  it('says what is loading while the sessions load, and shows no table', async () => {
    vi.mocked(aiPatternService.listSessions).mockReturnValue(new Promise(() => {}));
    await mount();
    expect(screen.getByRole('status')).toHaveTextContent('Loading discovery sessions');
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('shows the sessions under StrictMode, which unmounts and remounts the effects once', async () => {
    await mount(StrictMode);
    expect(screen.getByText('web.internal')).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows the empty message with its filters named for a screen reader when there are no sessions', async () => {
    serve([]);
    await mount();
    expect(screen.getByRole('textbox', { name: 'Search sessions' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Filter by status' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Filter by model' })).toBeInTheDocument();
    expect(screen.getByText('No discovery sessions found')).toBeInTheDocument();
    expect(screen.queryByText(/Could not load/)).toBeNull();
  });

  it('shows a failed load with its reason and a retry that reloads, not an empty table', async () => {
    vi.mocked(aiPatternService.listSessions).mockRejectedValue(new Error('Failed to load sessions: upstream down'));
    const user = userEvent.setup();
    await mount();
    expect(screen.getByText('Could not load discovery sessions')).toBeInTheDocument();
    expect(screen.getByText('Failed to load sessions: upstream down')).toBeInTheDocument();
    expect(screen.queryByText('No discovery sessions found')).toBeNull();
    expect(aiPatternService.listSessions).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(aiPatternService.listSessions).toHaveBeenCalledTimes(2);
  });
});

describe('DiscoverySessionsView figures', () => {
  const rowOf = (host: string) => screen.getByText(host).closest('tr') as HTMLElement;
  const headerIndex = (name: string) => screen.getAllByRole('columnheader').findIndex((h) => h.textContent === name);
  const cell = (host: string, header: string) => within(rowOf(host)).getAllByRole('cell')[headerIndex(header)];

  it('reads an unknown confidence, cost and duration as a dash, never 0% or $0.0000, and a real 0 as 0', async () => {
    serve([session({ confidenceScore: undefined, estimatedCost: undefined, durationMs: undefined })]);
    await mount();
    expect(cell('web.internal', 'Confidence').textContent).toBe(EMPTY_VALUE);
    expect(cell('web.internal', 'Cost').textContent).toBe(EMPTY_VALUE);
    expect(cell('web.internal', 'Duration').textContent).toBe(EMPTY_VALUE);
    expect(within(rowOf('web.internal')).queryByText('Not available yet')).toBeNull();
    expect(within(rowOf('web.internal')).queryByText('0%')).toBeNull();
    expect(within(rowOf('web.internal')).queryByText('$0.0000')).toBeNull();

    cleanup();
    serve([session({ confidenceScore: 0, estimatedCost: 0, durationMs: 0 })]);
    await mount();
    expect(cell('web.internal', 'Confidence')).toHaveTextContent(/^0%$/);
    expect(cell('web.internal', 'Cost')).toHaveTextContent(/^\$0\.0000$/);
    expect(cell('web.internal', 'Duration')).toHaveTextContent(/^0\.0s$/);
    expect(within(rowOf('web.internal')).queryByText('Not available yet')).toBeNull();
  });

  it('reads a session that reports no discovered CIs as a dash, never 0, and an empty list as 0', async () => {
    serve([session({ discoveredCIs: undefined })]);
    await mount();
    expect(cell('web.internal', 'CIs Found').textContent).toBe(EMPTY_VALUE);

    cleanup();
    serve([session({ discoveredCIs: [] })]);
    await mount();
    expect(cell('web.internal', 'CIs Found')).toHaveTextContent(/^0$/);
  });
});
