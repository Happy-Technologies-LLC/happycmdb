// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-4276: in every chart, legend and tooltip text is in the primary text colour and the series colour is on a
// marker. Real Recharts draws the charts; only the data sources are replaced.

import { cloneElement, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@/tests/utils/test-utils';
import { render as renderBare } from '@testing-library/react';
import { ToastProvider } from '@/contexts/ToastContext';
import { CHART_COLORS } from '@happy-technologies/design-system';
import { brand, ciTypeColors } from '@/lib/brandColors';
import ciService from '@/services/ci.service';
import Dashboard from '@/pages/Dashboard';
import { CIODashboard } from '@/pages/dashboards/CIODashboard';
import { ExecutiveDashboard } from '@/pages/dashboards/ExecutiveDashboard';
import { FinOpsDashboard } from '@/pages/dashboards/FinOpsDashboard';
import FinancialManagement from '@/pages/FinancialManagement';
import ConnectorConfigDetail from '@/pages/connectors/ConnectorConfigDetail';
import { CostBreakdownChart } from '@/components/dashboard/CostBreakdownChart';
import { CostAnalyticsDashboard } from '@/components/ai/CostAnalyticsDashboard';
import { PatternLearningOverview } from '@/components/ai/PatternLearningOverview';
import { ChangeTimeline } from '@/components/analytics/ChangeTimeline';
import { HealthMetrics } from '@/components/analytics/HealthMetrics';
import { TypeDistribution } from '@/components/analytics/TypeDistribution';
import { DiscoveryStats } from '@/components/analytics/DiscoveryStats';
import { EnvironmentStats } from '@/components/analytics/EnvironmentStats';
import { StatusBreakdown } from '@/components/analytics/StatusBreakdown';
import { TopConnectedCIs } from '@/components/analytics/TopConnectedCIs';
import { RelationshipMatrix } from '@/components/analytics/RelationshipMatrix';
import { ImpactChart } from '@/components/visualization/ImpactChart';
import { ImpactPredictionPanel } from '@/components/impact/ImpactPredictionPanel';
import { ImpactPredictionGraph } from '@/components/impact/ImpactPredictionGraph';

const data = vi.hoisted(() => ({
  cio: undefined as unknown,
  executive: undefined as unknown,
  finops: undefined as unknown,
  analytics: {} as Record<string, unknown>,
  sessions: {} as Record<string, unknown>,
  patterns: [] as unknown[],
  dependencies: undefined as unknown,
  connector: undefined as unknown,
}));

// jsdom lays nothing out, so the real ResponsiveContainer measures 0x0 and draws no chart.
vi.mock('recharts', async () => {
  const actual = await vi.importActual<typeof import('recharts')>('recharts');
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: ReactElement<{ width?: number; height?: number }> }) =>
      cloneElement(children, { width: 800, height: 400 }),
  };
});

vi.mock('@/hooks/useDashboardData', () => {
  const read = (value: unknown) => ({ data: value, loading: false, error: null, refetch: vi.fn() });
  return {
    useTimeRange: (start: string) => ({ timeRange: { start, end: 'now', label: start }, updateTimeRange: vi.fn() }),
    useExportDashboard: () => ({ exportData: vi.fn(), exportToPDF: vi.fn(), exportToExcel: vi.fn() }),
    useCIODashboard: () => read(data.cio),
    useExecutiveDashboard: () => read(data.executive),
    useFinOpsDashboard: () => {
      const finops = data.finops as Record<string, unknown>;
      return {
        unavailable: [],
        ...Object.fromEntries(Object.entries(finops).map(([key, value]) => [key, read(value)])),
      };
    },
  };
});

vi.mock('@/hooks/useAnalytics', () => {
  const read = (key: string) => () => ({ data: data.analytics[key], loading: false, error: null, refetch: vi.fn() });
  return {
    useChangeTimeline: read('timeline'),
    useHealthMetrics: read('health'),
    useCICountsByType: read('types'),
    useDiscoveryStats: read('discovery'),
    useCICountsByEnvironment: read('environments'),
    useCICountsByStatus: read('statuses'),
    useTopConnectedCIs: read('connected'),
    useRelationshipMatrix: read('matrix'),
  };
});

vi.mock('@/hooks/useDiscoverySessions', () => {
  const loadCostAnalytics = vi.fn();
  return { useDiscoverySessions: () => ({ ...data.sessions, loadCostAnalytics }) };
});
vi.mock('@/hooks/useAIPatterns', () => ({
  useAIPatterns: () => ({ patterns: data.patterns, loading: false, error: null, loadPatterns: vi.fn() }),
}));

vi.mock('@/hooks/useCIRelationships', () => ({ useImpactAnalysis: () => ({ data: data.dependencies }) }));
vi.mock('@/api/impact', () => ({
  impactApi: {
    predict: vi.fn(async () => ({ risk_level: 'high', impact_score: 70, blast_radius: 2, critical_path: [] })),
    // Left unanswered, so no Cytoscape instance is built.
    getGraph: vi.fn(() => new Promise(() => {})),
  },
}));
vi.mock('@/services/connector.service', () => ({
  connectorService: { getConnectorConfiguration: async () => data.connector },
}));
vi.mock('@/components/estate/EstateHub', () => ({ EstateHub: () => null }));
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => true }));

const PRIMARY = 'text-[var(--hh-text-primary)]';
const TEXT_COLOUR_CLASS = /^text-(?!(xs|sm|base|lg|xl|[2-9]xl|left|center|right)$)/;

/** What decides an element's text colour: itself or its nearest ancestor that sets one. */
function textColour(element: Element): string {
  for (let node: Element | null = element; node; node = node.parentElement) {
    const inline = (node as HTMLElement).style.color;
    if (inline) return inline;
    const own = [...node.classList].find((name) => TEXT_COLOUR_CLASS.test(name));
    if (own) return own;
    // The design system gives these their own colour, so they do not inherit.
    if (node.matches('p, h1, h2, h3, h4')) return `<${node.tagName.toLowerCase()}> default`;
  }
  return 'inherited';
}

/** Every piece of text under `root` with its colour. */
function textsOf(root: Element): { text: string; colour: string }[] {
  const found: { text: string; colour: string }[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent?.trim()) found.push({ text: node.textContent, colour: textColour(node.parentElement!) });
  }
  return found;
}

function expectPrimary(root: Element) {
  const texts = textsOf(root);
  expect(texts.length).toBeGreaterThan(0);
  expect(texts.filter(({ colour }) => colour !== PRIMARY)).toEqual([]);
}

/** A colour as the DOM reports it back. */
function css(colour: string): string {
  const probe = document.createElement('span');
  probe.style.backgroundColor = colour;
  expect(probe.style.backgroundColor, colour).not.toBe('');
  return probe.style.backgroundColor;
}

const markersOf = (root: Element) =>
  [...root.querySelectorAll<HTMLElement>('[data-chart-marker]')].map((marker) => marker.style.backgroundColor);

/** The `count` charts of the view, in document order. */
async function charts(container: Element, count: number): Promise<Element[]> {
  return waitFor(() => {
    const found = [...container.querySelectorAll('.recharts-wrapper')];
    expect(found).toHaveLength(count);
    return found;
  });
}

/**
 * Points at a mark until its tooltip opens: an event that lands before an animating chart has settled is lost.
 */
async function openTooltip(chart: Element, point: () => void): Promise<Element> {
  return waitFor(
    () => {
      point();
      const wrapper = chart.querySelector<HTMLElement>('.recharts-tooltip-wrapper');
      expect(wrapper?.style.visibility).toBe('visible');
      return wrapper!.firstElementChild!;
    },
    { timeout: 4000 },
  );
}

/** The open tooltip: its text colour is checked, its lines and marker colours are returned. */
async function tooltip(chart: Element, point: () => void) {
  const box = await openTooltip(chart, point);
  expectPrimary(box);
  return { lines: [...box.children].map((child) => child.textContent), markers: markersOf(box) };
}

/** Tooltip of a cartesian chart at the pointer position `x`; the first category is at the left or the top. */
const onPlot = (chart: Element, x = 200, y = 60) =>
  tooltip(chart, () => fireEvent.mouseMove(chart, { clientX: x, clientY: y }));

const onSlice = (chart: Element, index = 0) =>
  tooltip(chart, () => {
    const slice = chart.querySelectorAll('.recharts-pie-sector')[index];
    expect(slice).toBeDefined();
    fireEvent.mouseEnter(slice);
  });

/** Points at the treemap tile labelled `name`. */
const pointAtTile = (chart: Element, name: string) => () => {
  const label = [...chart.querySelectorAll('.recharts-treemap-depth-1 text, .recharts-treemap-depth-2 text')].find(
    (text) => text.textContent === name,
  );
  expect(label, name).toBeDefined();
  fireEvent.mouseEnter(label!.parentElement!.querySelector('path, rect')!);
};

const onTile = (chart: Element, name: string) => tooltip(chart, pointAtTile(chart, name));

/** A Recharts legend: every label is primary, and every icon keeps its series colour. */
async function legend(chart: Element, expected: [label: string, colour: string][]) {
  const items = await waitFor(() => {
    const found = [...chart.querySelectorAll('.recharts-legend-item')];
    expect(found).toHaveLength(expected.length);
    return found;
  });
  for (const item of items) expectPrimary(item);
  const drawn = items.map((item) => {
    const icon = item.querySelector('.recharts-legend-icon')!;
    const stroke = icon.getAttribute('stroke');
    return [item.textContent, stroke && stroke !== 'none' ? stroke : icon.getAttribute('fill')];
  });
  expect(drawn.sort()).toEqual([...expected].sort());
}

const trend = [{ month: 'Jan', compute: 1000, storage: 2000, network: 3000, total: 6000, budget: 7000 }];

beforeEach(() => {
  data.analytics = {};
  data.dependencies = undefined;
});

describe('analytics charts', () => {
  it('ChangeTimeline: primary tooltip text with a marker per series', async () => {
    data.analytics.timeline = [{ date: '2026-11-18T12:00:00', created: 3, updated: 2, deleted: 1 }];
    const { container } = render(<ChangeTimeline />);
    const [chart] = await charts(container, 1);

    const tip = await onPlot(chart);

    expect(tip.lines).toEqual(['11/18', 'Created: 3', 'Updated: 2', 'Deleted: 1']);
    expect(tip.markers).toEqual([css(brand.success), css(brand.sky), css(brand.danger)]);
  });

  it('HealthMetrics: primary legend and tooltip text with series colours on the icons and markers', async () => {
    data.analytics.health = [{ timestamp: '2026-11-18T10:30:00', cpu_usage: 41.25, memory_usage: 62, disk_usage: 7.5 }];
    const { container } = render(<HealthMetrics />);
    await userEvent.setup().type(screen.getByLabelText('CI ID'), 'server-001');
    const [chart] = await charts(container, 1);

    await legend(chart, [
      ['CPU', brand.warning],
      ['Memory', brand.sky],
      ['Disk', brand.success],
    ]);
    const tip = await onPlot(chart);

    expect(tip.lines).toEqual(['11/18 10:30', 'CPU: 41.3%', 'Memory: 62.0%', 'Disk: 7.5%']);
    expect(tip.markers).toEqual([css(brand.warning), css(brand.sky), css(brand.success)]);
  });

  it('TypeDistribution: primary text in its own legend and in the tooltip, slice colour on the markers', async () => {
    data.analytics.types = [
      { ci_type: 'server', count: 1500 },
      { ci_type: 'database', count: 500 },
    ];
    const { container } = render(<TypeDistribution />);
    const [chart] = await charts(container, 1);

    const list = await waitFor(() => {
      const found = chart.querySelector('.recharts-legend-wrapper [data-chart-marker]');
      expect(found).not.toBeNull();
      return chart.querySelector('.recharts-legend-wrapper')!;
    });
    expectPrimary(list);
    expect(list.textContent).toBe('server: 1,500 (75.0%)database: 500 (25.0%)');
    expect(markersOf(list)).toEqual([css(CHART_COLORS[0]), css(CHART_COLORS[1])]);

    const tip = await onSlice(chart, 1);
    expect(tip.lines).toEqual(['database', '500 (25.0%)']);
    expect(tip.markers).toEqual([css(CHART_COLORS[1])]);
  });

  it('DiscoveryStats: primary tooltip text with the slice colour on the marker', async () => {
    data.analytics.discovery = {
      summary: { total_cis: 10, unique_types: 2 },
      by_provider: [
        { discovery_provider: 'aws', count: 7 },
        { discovery_provider: 'ssh', count: 3 },
      ],
    };
    const { container } = render(<DiscoveryStats />);
    const [chart] = await charts(container, 1);

    const tip = await onSlice(chart, 1);

    expect(tip.lines).toEqual(['ssh', '3 discoveries']);
    expect(tip.markers).toEqual([css(brand.success)]);
  });

  it.each([
    {
      name: 'EnvironmentStats',
      Component: EnvironmentStats,
      key: 'environments',
      row: { environment: 'staging', count: 4 },
      colour: brand.warning,
      entries: ['Production', 'Staging', 'Development', 'Test'],
    },
    {
      name: 'StatusBreakdown',
      Component: StatusBreakdown,
      key: 'statuses',
      row: { status: 'maintenance', count: 4 },
      colour: brand.warning,
      entries: ['Active', 'Inactive', 'Maintenance', 'Decommissioned'],
    },
  ])('$name: primary legend and tooltip text, bar colour on the marker', async ({ Component, key, row, colour, entries }) => {
    data.analytics[key] = [row];
    const { container } = render(<Component />);
    const [chart] = await charts(container, 1);

    const legendRow = screen.getByText(entries[0]).parentElement!.parentElement!;
    expectPrimary(legendRow);
    expect([...legendRow.children].map((entry) => entry.textContent)).toEqual(entries);
    expect(markersOf(legendRow)).toHaveLength(entries.length);
    expect(markersOf(legendRow)).toContain(css(colour));

    const tip = await onPlot(chart);
    expect(tip.lines).toEqual([Object.values(row)[0], 'Count: 4 (100.0%)']);
    expect(tip.markers).toEqual([css(colour)]);
  });

  it('TopConnectedCIs: primary tooltip text, including the CI type, with the bar colour on the marker', async () => {
    data.analytics.connected = [{ ci_id: '1', ci_name: 'db-01', ci_type: 'database', connection_count: 12 }];
    const { container } = render(<TopConnectedCIs />);
    const [chart] = await charts(container, 1);

    const tip = await onPlot(chart, 400, 100);

    expect(tip.lines).toEqual(['db-01database', 'Connections: 12']);
    expect(tip.markers).toEqual([css(brand.sky)]);
  });

  it('RelationshipMatrix: draws the intensity scale labels in the primary text colour', () => {
    data.analytics.matrix = [{ source_type: 'server', target_type: 'database', relationship_type: 'USES', count: 9 }];
    render(<RelationshipMatrix />);

    for (const label of ['Intensity', '0', 'Max: 9']) {
      expect(textColour(screen.getByText(label, { exact: true, selector: 'p, span' })), label).toBe(PRIMARY);
    }
  });
});

describe('dashboards', () => {
  it('Dashboard: status and environment slices and the CI type bars', async () => {
    vi.spyOn(ciService, 'getDashboardStats').mockResolvedValue({
      total_cis: 4,
      by_status: { active: 3, maintenance: 1 },
      by_environment: { production: 4 },
      by_type: { 'virtual-machine': 4 },
      recent_discoveries: [],
    } as never);
    const { container } = render(<Dashboard />);
    const [status, environment, types] = await charts(container, 3);

    const statusTip = await onSlice(status);
    expect(statusTip.lines).toEqual(['Active : 3']);
    expect(statusTip.markers).toEqual([css(status.querySelector('.recharts-sector')!.getAttribute('fill')!)]);

    const environmentTip = await onSlice(environment);
    expect(environmentTip.lines).toEqual(['Production : 4']);
    expect(environmentTip.markers).toEqual([css(environment.querySelector('.recharts-sector')!.getAttribute('fill')!)]);

    await legend(types, [['Count', brand.sky]]);
    const typeTip = await onPlot(types);
    expect(typeTip.lines).toEqual(['Virtual Machine', 'Count : 4']);
    expect(typeTip.markers).toEqual([css(brand.sky)]);
  });

  it('CIODashboard: all five charts', async () => {
    data.cio = {
      serviceAvailability: [{ tier: 'tier_1', averageAvailability: 99.5, slaTarget: 99 }],
      changeSuccessRates: { successful: 90, failed: 6, rollbacks: 4, total: 100, successRate: 90 },
      incidentResponseTimes: [{ priority: 'P1', mttr: 2.5, target: 4, count: 7 }],
      configurationAccuracy: {},
      costByCapability: [{ capability: 'Payments', cost: 1200000, budgetAllocated: 1000000, variance: -200000 }],
      capacityPlanning: [{ month: 'Jan', computeUtilization: 60, storageUtilization: 50, networkUtilization: 40 }],
      unavailable: [],
    };
    const { container } = render(<CIODashboard />);
    const [availability, changes, mttr, cost, capacity] = await charts(container, 5);

    await legend(availability, [
      ['Availability %', brand.sky],
      ['SLA Target %', brand.success],
    ]);
    const availabilityTip = await onPlot(availability);
    expect(availabilityTip.lines).toEqual(['tier_1', 'Availability % : 99.5', 'SLA Target % : 99']);
    expect(availabilityTip.markers).toEqual([css(brand.sky), css(brand.success)]);

    const changeTip = await onSlice(changes, 1);
    expect(changeTip.lines).toEqual(['Failed : 6']);
    expect(changeTip.markers).toEqual([css(brand.danger)]);

    await legend(mttr, [
      ['Actual MTTR', brand.danger],
      ['Target MTTR', brand.success],
    ]);
    const mttrTip = await onPlot(mttr);
    expect(mttrTip.lines).toEqual(['P1', 'Actual MTTR : 2.5', 'Target MTTR : 4']);
    expect(mttrTip.markers).toEqual([css(brand.danger), css(brand.success)]);

    await legend(cost, [
      ['Actual Cost', 'var(--hh-chart-4)'],
      ['Budget', brand.success],
    ]);
    const costTip = await onPlot(cost, 400, 100);
    expect(costTip.lines).toEqual(['Payments', 'Actual Cost : $1.2M', 'Budget : $1.0M']);
    expect(costTip.markers).toEqual([css('var(--hh-chart-4)'), css(brand.success)]);

    await legend(capacity, [
      ['Compute', 'var(--hh-chart-4)'],
      ['Storage', brand.sky],
      ['Network', brand.success],
    ]);
    const capacityTip = await onPlot(capacity);
    expect(capacityTip.lines).toEqual(['Jan', 'Compute : 60', 'Storage : 50', 'Network : 40']);
    expect(capacityTip.markers).toEqual([css('var(--hh-chart-4)'), css(brand.sky), css(brand.success)]);
  });

  it('ExecutiveDashboard: spend treemap, cost trend, health and cost driver charts', async () => {
    data.executive = {
      totalITSpend: 5000,
      serviceHealthByTier: [{ tier: 'tier_1', averageHealthScore: 88 }],
      riskMatrix: { services: [] },
      valueScorecard: [],
      costByCapability: [
        { capability: 'Payments', totalCost: 4000, businessServices: [{ serviceName: 'Checkout', monthlyCost: 4000 }] },
      ],
      costTrends: trend,
      topCostDrivers: [{ serviceId: 's', serviceName: 'Checkout', monthlyCost: 4000 }],
      unavailable: [],
    };
    const { container } = render(<ExecutiveDashboard />);
    const [spend, costs, health, drivers] = await charts(container, 4);

    // A sub-category tile is white, and so is its marker.
    const tile = await onTile(spend, 'Checkout');
    expect(tile.lines).toEqual(['Checkout', 'Cost: $4K']);
    expect(tile.markers).toEqual([css('white')]);

    await legend(costs, [
      ['Total Cost', brand.sky],
      ['Budget', brand.success],
    ]);
    const costTip = await onPlot(costs);
    expect(costTip.lines).toEqual(['Jan', 'Total Cost: $6K', 'Budget: $7K']);
    expect(costTip.markers).toEqual([css(brand.sky), css(brand.success)]);

    await legend(health, [['Health Score', 'var(--hh-chart-4)']]);
    const healthTip = await onPlot(health);
    expect(healthTip.lines).toEqual(['tier_1', 'Health Score : 88']);
    expect(healthTip.markers).toEqual([css('var(--hh-chart-4)')]);

    const driverTip = await onPlot(drivers, 400, 100);
    expect(driverTip.lines).toEqual(['Checkout', 'Monthly Cost : $4K']);
    expect(driverTip.markers).toEqual([css(brand.sky)]);
  });

  it('FinOpsDashboard: stacked spend, on-premise pie, TCO, tower treemap and budget charts', async () => {
    data.finops = {
      cloudCosts: [{ month: 'Jan', compute: 1000, storage: 2000, total: 3000 }],
      onPremVsCloud: {
        onPremCost: 4000,
        cloudCost: 6000,
        totalCost: 10000,
        tcoComparison: [{ category: 'Compute', onPrem: 100, cloud: 200 }],
      },
      costByTower: [{ tower: 'Network', cost: 9000 }],
      budgetVariance: [{ capability: 'Payments', budgetAllocated: 500, actualSpend: 400 }],
      unitEconomics: [],
      costOptimization: { totalPotentialSavings: 1, recommendations: [] },
    };
    const { container } = render(<FinOpsDashboard />);
    const [spend, onPrem, tco, towers, budget] = await charts(container, 5);

    await legend(spend, [
      ['Compute', 'var(--hh-chart-4)'],
      ['Storage', brand.sky],
      ['Network', brand.success],
      ['Data', brand.warning],
      ['Security', brand.danger],
      ['Applications', brand.coral],
    ]);
    const spendTip = await onPlot(spend);
    expect(spendTip.lines).toEqual(['Jan', 'Compute: $1K', 'Storage: $2K']);
    expect(spendTip.markers).toEqual([css('var(--hh-chart-4)'), css(brand.sky)]);

    const onPremTip = await onSlice(onPrem);
    expect(onPremTip.lines).toEqual(['On-Premise : $4K']);
    expect(onPremTip.markers).toEqual([css('var(--hh-chart-4)')]);

    await legend(tco, [
      ['On-Premise', 'var(--hh-chart-4)'],
      ['Cloud', brand.sky],
    ]);
    const tcoTip = await onPlot(tco);
    expect(tcoTip.lines).toEqual(['Compute', 'On-Premise : $100', 'Cloud : $200']);
    expect(tcoTip.markers).toEqual([css('var(--hh-chart-4)'), css(brand.sky)]);

    const towerTip = await onTile(towers, 'Network');
    expect(towerTip.lines).toEqual(['Network', 'Cost: $9K']);
    expect(towerTip.markers).toEqual([css(brand.sky)]);

    await legend(budget, [
      ['Budget', brand.success],
      ['Actual', brand.sky],
    ]);
    const budgetTip = await onPlot(budget, 400, 100);
    expect(budgetTip.lines).toEqual(['Payments', 'Budget : $500', 'Actual : $400']);
    expect(budgetTip.markers).toEqual([css(brand.success), css(brand.sky)]);
  });

  it('CostBreakdownChart pie: primary tooltip text with the slice colour on the marker', async () => {
    const { container } = render(
      <CostBreakdownChart
        type="pie"
        data={[{ name: 'Compute', value: 2000000, children: [{ name: 'VMs', value: 2000000 }] }]}
      />,
    );
    const [chart] = await charts(container, 1);

    const tip = await onSlice(chart);

    expect(tip.lines).toEqual(['Compute', 'Cost: $2.00M', '1 sub-categories']);
    expect(tip.markers).toEqual([css(CHART_COLORS[0])]);
  });

  it('FinancialManagement: trend lines and tower pie', async () => {
    const { container } = render(<FinancialManagement />);
    const [trends, towers] = await charts(container, 2);

    await legend(trends, [
      ['Compute', CHART_COLORS[1]],
      ['Applications', CHART_COLORS[0]],
      ['Storage', CHART_COLORS[5]],
      ['Budget', CHART_COLORS[4]],
    ]);
    const trendTip = await onPlot(trends, 70);
    expect(trendTip.lines).toEqual([
      'Jan',
      'Compute : $45,000',
      'Applications : $15,000',
      'Storage : $12,000',
      'Budget : $100,000',
    ]);
    expect(trendTip.markers).toEqual([CHART_COLORS[1], CHART_COLORS[0], CHART_COLORS[5], CHART_COLORS[4]].map(css));

    const towerTip = await onSlice(towers, 2);
    expect(towerTip.lines).toEqual(['Storage : $17,000']);
    expect(towerTip.markers).toEqual([css(CHART_COLORS[2])]);
  });

  it('ConnectorConfigDetail: performance trend on the Metrics tab', async () => {
    data.connector = {
      id: 'cfg-1',
      name: 'Prod AWS',
      connectorType: 'aws',
      enabled: true,
      enabledResources: [],
      createdAt: '2026-10-01T00:00:00Z',
      updatedAt: '2026-10-02T00:00:00Z',
      connector: { resources: [] },
      runs: [
        { id: 'r1', status: 'COMPLETED', startedAt: '2026-11-01T10:00:00Z', recordsLoaded: 40, durationMs: 2500 },
      ],
      metrics: { totalRuns: 1, successfulRuns: 1, failedRuns: 0, successRate: 100, resourceMetrics: [] },
    };
    const user = userEvent.setup();
    const { container } = renderBare(
      <QueryClientProvider client={new QueryClient()}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/connectors/cfg-1']}>
            <Routes>
              <Route path="/connectors/:id" element={<ConnectorConfigDetail />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
    await user.click(await screen.findByRole('tab', { name: /metrics/i }));
    const [chart] = await charts(container, 1);

    await legend(chart, [
      ['Records Loaded', CHART_COLORS[0]],
      ['Duration (s)', CHART_COLORS[1]],
    ]);
    const tip = await onPlot(chart, 100);

    expect(tip.lines.slice(1)).toEqual(['Records Loaded : 40', 'Duration (s) : 2.5']);
    expect(tip.markers).toEqual([css(CHART_COLORS[0]), css(CHART_COLORS[1])]);
  });
});

describe('AI charts', () => {
  const costByDay = [{ date: new Date().toISOString().slice(0, 10), cost: 1.5, sessions: 4 }];
  const day = new Date(`${costByDay[0].date}T00:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

  beforeEach(() => {
    data.sessions = {
      loading: false,
      costLoading: false,
      costPending: false,
      costError: null,
      costBounds: null,
      learningStats: null,
      costAnalytics: {
        totalCost: 12,
        totalSessions: 4,
        costByModel: [{ aiModel: 'claude', cost: 10, sessions: 4 }],
        costByDay,
      },
    };
  });

  it('CostAnalyticsDashboard: cost, session and model charts', async () => {
    const { container } = render(<CostAnalyticsDashboard />);
    const [costs, sessions, models] = await charts(container, 3);

    const costTip = await onPlot(costs);
    expect(costTip.lines).toEqual([day, 'Cost : $1.5000']);
    expect(costTip.markers).toEqual([css(brand.sky)]);

    const sessionTip = await onPlot(sessions);
    expect(sessionTip.lines).toEqual([day, 'sessions : 4']);
    expect(sessionTip.markers).toEqual([css('var(--hh-chart-4)')]);

    const modelTip = await onSlice(models);
    expect(modelTip.lines).toEqual(['claude : $10.0000']);
    expect(modelTip.markers).toEqual([css(CHART_COLORS[0])]);
  });

  it('PatternLearningOverview: cost trend and pattern status charts', async () => {
    data.patterns = [{ status: 'review', isActive: false, confidenceScore: 0.9, usageCount: 0, successCount: 0 }];
    const { container } = render(<PatternLearningOverview />);
    const [costs, statuses] = await charts(container, 2);

    const costTip = await onPlot(costs);
    expect(costTip.lines).toEqual([day, 'cost : 1.5']);
    expect(costTip.markers).toEqual([css(brand.sky)]);

    // Only "Review" has a count, so it is the one sector with a size.
    const statusTip = await onSlice(statuses, 0);
    expect(statusTip.lines).toEqual(['Review : 1']);
    expect(statusTip.markers).toEqual([css(brand.warning)]);
  });
});

describe('impact views', () => {
  const ci = (name: string, type: string) => ({
    id: name,
    name,
    type,
    status: 'active',
    environment: 'staging',
    attributes: {},
  });
  const analysis = {
    ci: ci('root', 'server'),
    upstream: [ci('up-db', 'database')],
    downstream: [ci('down-app', 'application')],
    impact_score: 0.2,
    affected_environments: [],
  };
  const riskLabels = ['Critical (80-100)', 'High (60-80)', 'Medium (40-60)', 'Low (0-40)'];

  /** The tile tooltip: its own text is primary (the type and status badges keep their tones). */
  async function tile(chart: Element, name: string) {
    const box = await openTooltip(chart, pointAtTile(chart, name));
    const colours = new Map(textsOf(box).map(({ text, colour }) => [text, colour]));
    expect(colours.get(name)).toBe(PRIMARY);
    expect(colours.get('Environment: ')).toBe(PRIMARY);
    expect(box.textContent).toContain('Environment: staging');
    return markersOf(box);
  }

  function expectRiskLegend() {
    for (const label of riskLabels) expect(textColour(screen.getByText(label)), label).toBe(PRIMARY);
    const entries = riskLabels.map((label) => screen.getByText(label).parentElement!);
    expect(entries.map((entry) => entry.querySelector('[data-chart-marker]')!.className.match(/bg-\S+/)![0])).toEqual([
      'bg-red-500',
      'bg-orange-500',
      'bg-yellow-500',
      'bg-blue-500',
    ]);
  }

  it('ImpactChart: tile tooltips mark the CI type colour', async () => {
    const { container } = render(<ImpactChart data={analysis as never} />);
    const [upstream, downstream] = await charts(container, 2);

    expect(await tile(upstream, 'up-db')).toEqual([css(ciTypeColors.database)]);
    expect(await tile(downstream, 'down-app')).toEqual([css(ciTypeColors.application)]);
  });

  it('ImpactPredictionPanel: tile tooltips and the risk legend', async () => {
    data.dependencies = analysis;
    const user = userEvent.setup();
    const { container } = render(<ImpactPredictionPanel ciId="root" ciName="root" />);
    const [upstream, downstream] = await charts(container, 2);

    expect(await tile(upstream, 'up-db')).toEqual([css(brand.impactDatabase)]);
    expect(await tile(downstream, 'down-app')).toEqual([css(brand.impactApplication)]);

    await user.click(screen.getByRole('button', { name: /run impact prediction|predict impact|analyze/i }));
    await screen.findByText(riskLabels[0]);
    expectRiskLegend();
  });

  it('ImpactPredictionGraph: risk legend', () => {
    render(<ImpactPredictionGraph ciId="root" />);
    expectRiskLegend();
  });
});
