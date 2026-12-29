// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { cloneElement, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { apiClient } from '@/services/api';
import { brand } from '@/lib/brandColors';
import { ChangeTimeline } from './ChangeTimeline';

// jsdom lays nothing out, so the real ResponsiveContainer measures 0x0 and draws no chart.
vi.mock('recharts', async () => {
  const actual = await vi.importActual<typeof import('recharts')>('recharts');
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: ReactElement<{ width?: number; height?: number }> }) =>
      cloneElement(children, { width: 600, height: 350 }),
  };
});

const SERIES = [
  ['Created', brand.success],
  ['Updated', brand.sky],
  ['Deleted', brand.danger],
] as const;

const original = apiClient.defaults.adapter;
beforeEach(() => {
  apiClient.defaults.adapter = async (config) => ({
    status: 200,
    statusText: 'OK',
    data: { success: true, data: [{ date: '2026-11-18', created: 3, updated: 2, deleted: 1 }] },
    headers: {},
    config,
  });
});
afterEach(() => {
  apiClient.defaults.adapter = original;
});

async function legend(): Promise<HTMLElement> {
  render(<ChangeTimeline />);
  return screen.findByRole('list');
}

describe('ChangeTimeline legend', () => {
  it('draws each legend label in the primary text color', async () => {
    const list = await legend();

    for (const [name] of SERIES) {
      expect(within(list).getByText(name)).toHaveClass('text-[var(--hh-text-primary)]');
    }
  });

  it('keeps each legend icon in its series color', async () => {
    const list = await legend();

    for (const [name, color] of SERIES) {
      const entry = within(list).getByText(name).closest('li');
      expect(entry?.querySelector('.recharts-legend-icon')).toHaveAttribute('stroke', color);
    }
  });
});
