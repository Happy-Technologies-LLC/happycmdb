// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * EnvironmentStats Component
 * Bar chart showing CI distribution by environment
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
import { useCICountsByEnvironment } from '../../hooks/useAnalytics';
import { ExportButton } from './ExportButton';
import { AnalyticsPanel } from './MetricCard';
import { brand } from '@/lib/brandColors';
import { ChartLegendItem, ChartTooltipContent } from '../common/chartText';

const ENVIRONMENT_COLORS: Record<string, string> = {
  production: brand.danger,
  staging: brand.warning,
  development: brand.success,
  test: brand.sky,
};

export const EnvironmentStats: React.FC = () => {
  const { data, loading, error, refetch } = useCICountsByEnvironment();

  const rows = data ?? [];

  const chartData = rows.map((item) => ({
    environment: item.environment,
    count: item.count,
    fill: ENVIRONMENT_COLORS[item.environment] || brand.sky,
  }));

  const totalCIs = rows.reduce((sum, item) => sum + item.count, 0);

  return (
    <AnalyticsPanel
      title="CI Distribution by Environment"
      loading={loading}
      error={error}
      onRetry={refetch}
      empty={!data || data.length === 0}
      emptyLabel="No data available"
      actions={<ExportButton data={rows} filename="ci_environment_stats" />}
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
                dataKey="environment"
                tick={{ fontSize: 12 }}
                tickFormatter={(value) =>
                  value.charAt(0).toUpperCase() + value.slice(1)
                }
              />
              <YAxis tick={{ fontSize: 12 }} />
              <Tooltip
                content={
                  <ChartTooltipContent
                    heading={(row) => row.environment}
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
            {Object.entries(ENVIRONMENT_COLORS).map(([env, color]) => (
              <ChartLegendItem key={env} color={color}>
                {env.charAt(0).toUpperCase() + env.slice(1)}
              </ChartLegendItem>
            ))}
          </div>
        </>
      )}
    </AnalyticsPanel>
  );
};
