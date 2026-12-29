// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * StatusBreakdown Component
 * Bar chart showing CI distribution by status
 */

import React from 'react';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Cell,
} from 'recharts';
import { useCICountsByStatus } from '../../hooks/useAnalytics';
import { ExportButton } from './ExportButton';
import { AnalyticsPanel } from './MetricCard';
import { brand } from '@/lib/brandColors';
import { ChartLegendItem, ChartTooltipContent } from '../common/chartText';

const STATUS_COLORS: Record<string, string> = {
  active: brand.success,
  inactive: 'var(--hh-chart-8)',
  maintenance: brand.warning,
  decommissioned: brand.danger,
};

export const StatusBreakdown: React.FC = () => {
  const { data, loading, error, refetch } = useCICountsByStatus();

  const rows = data ?? [];

  const chartData = rows.map((item) => ({
    status: item.status,
    count: item.count,
    fill: STATUS_COLORS[item.status] || brand.sky,
  }));

  const totalCIs = rows.reduce((sum, item) => sum + item.count, 0);

  return (
    <AnalyticsPanel
      title="CI Status Breakdown"
      loading={loading}
      error={error}
      onRetry={refetch}
      empty={!data || data.length === 0}
      emptyLabel="No data available"
      actions={<ExportButton data={rows} filename="ci_status_breakdown" />}
    >
      {() => (
        <>
          <p className="text-sm text-muted-foreground font-medium mb-4">
            Total CIs: {totalCIs.toLocaleString()}
          </p>

          <ResponsiveContainer width="100%" height={300}>
            <BarChart
              data={chartData}
              margin={{ top: 20, right: 30, left: 20, bottom: 5 }}
            >
              <CartesianGrid strokeDasharray="3 3" />
              <XAxis
                dataKey="status"
                tick={{ fontSize: 12 }}
                tickFormatter={(value) =>
                  value.charAt(0).toUpperCase() + value.slice(1)
                }
              />
              <YAxis tick={{ fontSize: 12 }} />
              <Tooltip
                content={
                  <ChartTooltipContent
                    heading={(row) => row.status}
                    line={(entry) =>
                      `Count: ${entry.value.toLocaleString()} (${((entry.value / totalCIs) * 100).toFixed(1)}%)`
                    }
                  />
                }
                cursor={{ fill: brand.warmAlt }}
              />
              <Bar dataKey="count" radius={[8, 8, 0, 0]}>
                {chartData.map((entry, index) => (
                  <Cell
                    key={`cell-${index}`}
                    fill={entry.fill}
                  />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>

          <div className="flex flex-wrap justify-center mt-4 gap-4 text-xs">
            {Object.entries(STATUS_COLORS).map(([status, color]) => (
              <ChartLegendItem key={status} color={color}>
                {status.charAt(0).toUpperCase() + status.slice(1)}
              </ChartLegendItem>
            ))}
          </div>
        </>
      )}
    </AnalyticsPanel>
  );
};
