// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { aiPatternService, type CostAnalytics } from '@/services/ai-pattern.service';
import { toast } from 'sonner';
import { ToastProvider } from '@/contexts/ToastContext';
import { EMPTY_VALUE } from '@/lib/dashboardValue';
import { CostAnalyticsDashboard } from './CostAnalyticsDashboard';

// recharts needs a layout engine jsdom does not have. Only the pie slices are inspected: each Cell exposes its fill.
vi.mock('recharts', () => {
  const Empty = () => null;
  const Passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    ResponsiveContainer: Passthrough,
    PieChart: Passthrough,
    Pie: Passthrough,
    Cell: ({ fill }: { fill?: string }) => <i data-testid="pie-cell" data-fill={fill} />,
    AreaChart: Empty,
    Area: Empty,
    BarChart: Empty,
    Bar: Empty,
    XAxis: Empty,
    YAxis: Empty,
    CartesianGrid: Empty,
    Tooltip: Empty,
  };
});

const analytics = (overrides: Record<string, unknown> = {}) =>
  ({
    totalCost: 12.345,
    totalSessions: 42,
    avgCostPerSession: 0.294,
    costByModel: [{ aiModel: 'claude-sonnet-4', cost: 10, sessions: 20 }],
    costByDay: [{ date: '2026-10-01', cost: 1.5, sessions: 4 }],
    savingsFromPatterns: { totalSaved: 5.5, percentSaved: 31, patternHits: 120, aiDiscoveries: 42 },
    ...overrides,
  }) as unknown as CostAnalytics;

const serve = (data: CostAnalytics | null) =>
  vi.mocked(aiPatternService.getCostAnalytics).mockResolvedValue(data as CostAnalytics);
const failCostReads = () =>
  vi.mocked(aiPatternService.getCostAnalytics).mockRejectedValue(new Error('upstream down'));
/** Renders the view with the real hook and lets every read that can answer, answer. */
const mount = () =>
  act(async () => {
    render(
      <ToastProvider>
        <CostAnalyticsDashboard />
      </ToastProvider>,
    );
  });
/** Whole days between the `dateFrom` and `dateTo` a cost read was asked for. */
const daysOf = ([from, to]: [string?, string?]) =>
  Math.round((Date.parse(to as string) - Date.parse(from as string)) / (24 * 60 * 60 * 1000));

const selectRange = async (label: string) => {
  const user = userEvent.setup();
  await user.click(screen.getByRole('combobox', { name: 'Date range' }));
  await user.click(screen.getByRole('option', { name: label }));
};

/** Clicks "Try again" and expects exactly one more cost read, for the 30 days the view has selected. */
const retry = async () => {
  const read = vi.mocked(aiPatternService.getCostAnalytics);
  const before = read.mock.calls.length;
  await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
  expect(read).toHaveBeenCalledTimes(before + 1);
  expect(daysOf(read.mock.calls[before])).toBe(30);
};

beforeEach(() => {
  vi.spyOn(aiPatternService, 'listSessions').mockResolvedValue([]);
  vi.spyOn(aiPatternService, 'getLearningStats').mockResolvedValue(null as never);
  vi.spyOn(aiPatternService, 'getCostAnalytics').mockResolvedValue(analytics());
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('CostAnalyticsDashboard states', () => {
  it('says what is loading while the sessions load', async () => {
    vi.mocked(aiPatternService.listSessions).mockReturnValue(new Promise(() => {}));
    await mount();
    expect(screen.getByRole('status')).toHaveTextContent('Loading cost analytics');
  });

  it('shows the empty message with a retry that asks for the same date range again', async () => {
    serve(null);
    await mount();
    expect(screen.getByText('No cost data available')).toBeInTheDocument();
    expect(daysOf(vi.mocked(aiPatternService.getCostAnalytics).mock.lastCall!)).toBe(30);

    await retry();
  });

  it('shows a failed cost read with its reason, not "No cost data available"', async () => {
    failCostReads();
    await mount();
    expect(screen.getByText('Could not load cost analytics')).toBeInTheDocument();
    expect(screen.getByText('upstream down')).toBeInTheDocument();
    expect(screen.queryByText('No cost data available')).toBeNull();
  });

  it('keeps the failure on screen while a retry is unanswered, then replaces it with the figures', async () => {
    failCostReads();
    await mount();
    let answer!: (data: CostAnalytics) => void;
    vi.mocked(aiPatternService.getCostAnalytics).mockReturnValue(new Promise((resolve) => (answer = resolve)));

    await retry();
    expect(screen.getByText('Could not load cost analytics')).toBeInTheDocument();
    expect(screen.getByText('upstream down')).toBeInTheDocument();

    await act(async () => answer(analytics({ totalCost: 7 })));
    expect(screen.getByText('$7.00')).toBeInTheDocument();
    expect(screen.queryByText('Could not load cost analytics')).toBeNull();
    expect(screen.queryByText('upstream down')).toBeNull();
  });

  it('drops the failure when a retry answers with no cost data', async () => {
    failCostReads();
    await mount();
    serve(null);

    await retry();
    expect(await screen.findByText('No cost data available')).toBeInTheDocument();
    expect(screen.queryByText('Could not load cost analytics')).toBeNull();
  });

  it('keeps the figures on screen when the read for another date range fails', async () => {
    await mount();
    failCostReads();

    await selectRange('Last 7 days');
    expect(daysOf(vi.mocked(aiPatternService.getCostAnalytics).mock.lastCall!)).toBe(7);
    expect(screen.getByText('$0.2940')).toBeInTheDocument();
    expect(screen.queryByText('Could not load cost analytics')).toBeNull();
  });

  it('says which range the figures on screen are from after a read for another range fails', async () => {
    await mount();
    expect(screen.queryByText(/Showing figures for/)).toBeNull();
    failCostReads();

    await selectRange('Last 7 days');
    expect(screen.getByText(/Showing figures for the last 30 days/)).toHaveTextContent(
      'The selected range could not be loaded: upstream down',
    );

    serve(analytics());
    await selectRange('Last 90 days');
    expect(screen.queryByText(/Showing figures for/)).toBeNull();
  });

  it('keeps naming the range of the figures while the read for another range is unanswered', async () => {
    await mount();
    const read = vi.mocked(aiPatternService.getCostAnalytics);
    const slow = Promise.withResolvers<CostAnalytics>();
    read.mockReturnValueOnce(slow.promise);

    await selectRange('Last 7 days');
    expect(screen.getByRole('status')).toHaveTextContent(
      'Showing figures for the last 30 days. Loading the last 7 days',
    );
    expect(screen.getByText('$12.35')).toBeInTheDocument();

    await act(async () => slow.resolve(analytics({ totalCost: 7 })));
    expect(screen.getByText('$7.00')).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('does not blame an earlier failure on the range that is still being read', async () => {
    await mount();
    failCostReads();
    await selectRange('Last 7 days');
    vi.mocked(aiPatternService.getCostAnalytics).mockReturnValue(new Promise(() => {}));

    await selectRange('Last 90 days');
    expect(screen.getByRole('status')).toHaveTextContent('Loading the last 90 days');
    expect(screen.queryByText(/upstream down|could not be loaded/)).toBeNull();
  });

  it('reads cost only for the selected range, so an all-time answer cannot hide its failure', async () => {
    vi.mocked(aiPatternService.getCostAnalytics).mockImplementation((from) =>
      from ? Promise.reject(new Error('upstream down')) : Promise.resolve(analytics()),
    );
    await mount();
    expect(aiPatternService.getCostAnalytics).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Could not load cost analytics')).toBeInTheDocument();
    expect(screen.queryByText('Total Cost')).toBeNull();
  });

  it('says it is loading, not "No cost data available", until the first cost read has an answer', async () => {
    vi.mocked(aiPatternService.getCostAnalytics).mockReturnValue(new Promise(() => {}));
    await mount();
    expect(screen.getByRole('status')).toHaveTextContent('Loading cost analytics');
    expect(screen.queryByText('No cost data available')).toBeNull();
  });

  it('ignores the answer for an older range that arrives after a newer one', async () => {
    const errorToast = vi.spyOn(toast, 'error');
    await mount();
    const read = vi.mocked(aiPatternService.getCostAnalytics);
    const slowSuccess = Promise.withResolvers<CostAnalytics>();
    const slowFailure = Promise.withResolvers<CostAnalytics>();
    read.mockReturnValueOnce(slowSuccess.promise).mockReturnValueOnce(slowFailure.promise);
    await selectRange('Last 7 days');
    await selectRange('Last 90 days');
    serve(analytics({ totalCost: 30 }));
    await selectRange('Last 30 days');

    await act(async () => {
      slowSuccess.resolve(analytics({ totalCost: 7 }));
      slowFailure.reject(new Error('upstream down'));
    });
    expect(screen.getByText('$30.00')).toBeInTheDocument();
    expect(screen.queryByText('$7.00')).toBeNull();
    expect(screen.queryByText(/upstream down/)).toBeNull();
    expect(errorToast).not.toHaveBeenCalled();
  });
});

describe('CostAnalyticsDashboard figures', () => {
  it('reads cost figures that are null as unavailable, never $0, and real zero figures as 0', async () => {
    serve(analytics({ totalCost: null, avgCostPerSession: null, savingsFromPatterns: null, totalSessions: null }));
    await mount();
    expect(screen.getAllByText('Not available yet')).toHaveLength(3);
    expect(screen.queryByText('$0.00')).toBeNull();
    expect(screen.queryByText('$0.0000')).toBeNull();
    expect(screen.queryByText('0% saved')).toBeNull();
    expect(screen.queryByText(/null sessions/)).toBeNull();

    cleanup();
    serve(
      analytics({
        totalCost: 0,
        avgCostPerSession: 0,
        totalSessions: 0,
        costByModel: [],
        savingsFromPatterns: { totalSaved: 0, percentSaved: 0, patternHits: 0, aiDiscoveries: 0 },
      }),
    );
    await mount();
    expect(screen.getAllByText('$0.00')).toHaveLength(2);
    expect(screen.getByText('$0.0000')).toBeInTheDocument();
    expect(screen.getByText('0% saved')).toBeInTheDocument();
    expect(screen.queryByText('Not available yet')).toBeNull();
  });

  it('lists a model with an unknown cost as unavailable and never divides by zero sessions', async () => {
    serve(
      analytics({
        costByModel: [
          { aiModel: 'model-priced', cost: 3, sessions: 0 },
          { aiModel: 'model-unpriced', cost: null, sessions: 5 },
        ],
      }),
    );
    await mount();
    expect(screen.getByText('model-unpriced')).toBeInTheDocument();
    expect(screen.getByText('Not available yet')).toBeInTheDocument();
    expect(screen.getByText('$3.0000')).toBeInTheDocument();
    expect(screen.queryByText(/Infinity|NaN/)).toBeNull();
    expect(screen.queryByText(/\/session$/)).toBeNull();
  });

  it('shows the pattern learning impact "Total Saved" as money, with its dollar sign', async () => {
    await mount();
    const label = screen.getByText('Total Saved');
    expect(label.previousElementSibling).toHaveTextContent(/^\$5\.50$/);
  });

  it('draws a model in the same colour in the Cost by Model pie and in the Model Statistics list', async () => {
    serve(
      analytics({
        costByModel: [
          { aiModel: 'm-a', cost: 4, sessions: 2 },
          { aiModel: 'm-b', cost: null, sessions: 3 },
          { aiModel: 'm-c', cost: 6, sessions: 5 },
        ],
      }),
    );
    await mount();

    // Normalise through the style engine so a hex fill and an rgb() dot compare equal.
    const normalise = (colour: string | null) => {
      const probe = document.createElement('i');
      probe.style.backgroundColor = colour ?? '';
      return probe.style.backgroundColor;
    };
    const sliceColours = screen.getAllByTestId('pie-cell').map((cell) => normalise(cell.getAttribute('data-fill')));
    const dotColour = (model: string) =>
      (screen.getByText(model).parentElement?.previousElementSibling as HTMLElement).style.backgroundColor;

    expect(sliceColours).toHaveLength(2);
    expect(sliceColours[0]).not.toBe('');
    expect(sliceColours[0]).toBe(dotColour('m-a'));
    expect(sliceColours[1]).toBe(dotColour('m-c'));
    expect(dotColour('m-c')).not.toBe(dotColour('m-b'));
  });

  it('reads pattern hits and AI discoveries that are null as unavailable, never 0, and a real 0 as 0', async () => {
    serve(analytics({ savingsFromPatterns: { totalSaved: 5.5, percentSaved: 31, patternHits: null, aiDiscoveries: null } }));
    await mount();
    const hitsOf = (label: string) => screen.getByText(label).nextElementSibling?.textContent;
    expect(hitsOf('Pattern hits')).toBe(EMPTY_VALUE);
    expect(hitsOf('AI discoveries')).toBe(EMPTY_VALUE);

    cleanup();
    serve(analytics({ savingsFromPatterns: { totalSaved: 5.5, percentSaved: 31, patternHits: 0, aiDiscoveries: 0 } }));
    await mount();
    expect(hitsOf('Pattern hits')).toBe('0');
    expect(hitsOf('AI discoveries')).toBe('0');
  });
});
