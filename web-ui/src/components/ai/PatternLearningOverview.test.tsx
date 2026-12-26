// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { aiPatternService, type AIPattern, type CostAnalytics } from '@/services/ai-pattern.service';
import { ToastProvider } from '@/contexts/ToastContext';
import { EMPTY_VALUE } from '@/lib/dashboardValue';
import { PatternLearningOverview } from './PatternLearningOverview';

vi.mock('@/hooks/useWebSocket', () => ({ useWebSocket: () => ({}) }));
// recharts needs a layout engine jsdom does not have; the figures under test are not drawn by it.
vi.mock('recharts', () => {
  const Empty = () => null;
  const Passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    ResponsiveContainer: Passthrough,
    // Only the trend's points are inspected: their costs, in order.
    AreaChart: ({ data }: { data: Array<{ cost: number | null }> }) => (
      <i data-testid="cost-trend" data-costs={data.map((point) => point.cost).join(',')} />
    ),
    Area: Empty,
    XAxis: Empty,
    YAxis: Empty,
    CartesianGrid: Empty,
    Tooltip: Empty,
    PieChart: Empty,
    Pie: Empty,
    Cell: Empty,
  };
});

const pattern = (overrides: Partial<AIPattern> = {}): AIPattern => ({
  patternId: 'pattern-1',
  name: 'Pattern one',
  category: 'database',
  detectionCode: 'return true;',
  discoveryCode: 'return [];',
  author: 'test-author',
  confidenceScore: 0.9,
  status: 'active',
  isActive: true,
  createdAt: '2026-10-01T10:00:00Z',
  updatedAt: '2026-10-01T10:00:00Z',
  usageCount: 0,
  successCount: 0,
  failureCount: 0,
  ...overrides,
});

type LearningStats = Awaited<ReturnType<typeof aiPatternService.getLearningStats>>;

/** What the service answers; null is a read with no backing data. */
const serve = ({
  patterns = [],
  learningStats = null,
  costAnalytics = null,
}: {
  patterns?: AIPattern[];
  learningStats?: Partial<LearningStats> | null;
  costAnalytics?: Partial<CostAnalytics> | null;
}) => {
  vi.mocked(aiPatternService.listPatterns).mockResolvedValue(patterns);
  vi.mocked(aiPatternService.getLearningStats).mockResolvedValue(learningStats as LearningStats);
  vi.mocked(aiPatternService.getCostAnalytics).mockResolvedValue(costAnalytics as CostAnalytics);
};

const withSavings = (savingsFromPatterns: CostAnalytics['savingsFromPatterns']) =>
  serve({ learningStats: { totalSessions: 3 }, costAnalytics: { savingsFromPatterns } });

/** Renders the view with the real hooks and lets every read answer. */
const mount = () =>
  act(async () => {
    render(
      <ToastProvider>
        <PatternLearningOverview />
      </ToastProvider>,
    );
  });

/** The big figure of a labelled tile (MetricCard header label, or Stat label under its value). */
const figureOf = (label: string): string => {
  const el = screen.getByText(label);
  const tile = el.previousElementSibling?.classList.contains('hh-display') ? el.parentElement : el.parentElement?.parentElement;
  const figure = tile?.querySelector('.hh-display');
  if (!figure) throw new Error(`no figure found for ${label}`);
  return figure.textContent ?? '';
};

beforeEach(() => {
  vi.spyOn(aiPatternService, 'listSessions').mockResolvedValue([]);
  vi.spyOn(aiPatternService, 'listPatterns');
  vi.spyOn(aiPatternService, 'getLearningStats');
  vi.spyOn(aiPatternService, 'getCostAnalytics');
  serve({});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('PatternLearningOverview cost savings', () => {
  it('shows the saved amount as money, with its dollar sign', async () => {
    withSavings({ totalSaved: 5.5, percentSaved: 31, patternHits: 120, aiDiscoveries: 42 });
    await mount();
    expect(screen.getByText('$5.50 saved')).toBeInTheDocument();
  });

  it('shows a real zero saving as $0.00 saved', async () => {
    withSavings({ totalSaved: 0, percentSaved: 0, patternHits: 0, aiDiscoveries: 0 });
    await mount();
    expect(screen.getByText('$0.00 saved')).toBeInTheDocument();
  });
});

describe('PatternLearningOverview cost trend', () => {
  it('asks once for all-time cost, with no date bounds', async () => {
    await mount();
    expect(vi.mocked(aiPatternService.getCostAnalytics).mock.calls).toEqual([[undefined, undefined]]);
  });

  it('draws only the last 30 days of it, as the chart title says', async () => {
    const day = (daysAgo: number, cost: number) => ({
      date: new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
      cost,
      sessions: 1,
    });
    serve({ costAnalytics: { costByDay: [day(80, 4), day(31, 3), day(29, 2), day(1, 1)] } });
    await mount();
    expect(screen.getByTestId('cost-trend')).toHaveAttribute('data-costs', '2,1');
  });
});

describe('PatternLearningOverview unknown figures', () => {
  it('reads figures with no backing data as unavailable, never 0 or 0%', async () => {
    // No stats, no savings, one pattern that was never used and has no confidence score.
    serve({ patterns: [pattern({ confidenceScore: null as unknown as number, usageCount: 0, isActive: false, status: 'draft' })] });
    await mount();

    expect(figureOf('Discovery Sessions')).toBe(EMPTY_VALUE);
    expect(figureOf('Avg Confidence')).toBe(EMPTY_VALUE);
    expect(figureOf('Cost Savings')).toBe(EMPTY_VALUE);
    expect(figureOf('Auto-Approved')).toBe(EMPTY_VALUE);
    expect(figureOf('Success Rate')).toBe(EMPTY_VALUE);
    expect(figureOf('Pattern Hits')).toBe(EMPTY_VALUE);
    expect(screen.queryByText('0%')).toBeNull();
    expect(screen.queryByText('Learning active')).toBeNull();
  });

  it('shows real zeros as 0 and 0%, not as unavailable', async () => {
    // A used pattern with no successes and a zero confidence score: known, and zero.
    serve({
      patterns: [pattern({ confidenceScore: 0, usageCount: 5, successCount: 0, failureCount: 5 })],
      learningStats: { totalSessions: 0, autoApproved: 0 },
      costAnalytics: { savingsFromPatterns: { totalSaved: 0, percentSaved: 0, patternHits: 0, aiDiscoveries: 0 } },
    });
    await mount();

    expect(figureOf('Discovery Sessions')).toBe('0');
    expect(figureOf('Avg Confidence')).toBe('0%');
    expect(figureOf('Auto-Approved')).toBe('0');
    expect(figureOf('Success Rate')).toBe('0%');
    expect(figureOf('Pattern Hits')).toBe('0');
    expect(screen.queryByText('Not available yet')).toBeNull();
  });
});
