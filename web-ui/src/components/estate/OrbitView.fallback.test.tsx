// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-1952: the SVG orbit is what shows when the three.js chunk is not wanted or cannot be loaded. The lazy module is
// never successfully imported in this file, so `loaded` counts every attempt to evaluate it.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { buildSample } from '@/lib/estate';

const chunk = vi.hoisted(() => ({ loaded: 0 }));
vi.mock('./OrbitStage', () => {
  chunk.loaded += 1;
  throw new Error('chunk blocked');
});

const { OrbitView } = await import('./EstateHub');

const sample = buildSample([{ id: 'db-1', name: 'orders-db', type: 'database' }], []);
afterEach(cleanup);

describe('orbit view: the chunk is only fetched when it can be used', () => {
  it('shows the SVG orbit and never evaluates the three.js chunk when WebGL is not available', async () => {
    const onOpen = vi.fn();
    render(<OrbitView sample={sample} filter={null} onOpen={onOpen} webgl={() => false} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20)); // room for a wrongly started import to land
    });
    expect(chunk.loaded).toBe(0);
    expect(screen.queryByRole('img')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'orders-db, database' }));
    expect(onOpen).toHaveBeenCalledWith('db-1');
  });

  it('keeps the SVG orbit, working, when the chunk is blocked or fails to load', async () => {
    const onOpen = vi.fn();
    render(<OrbitView sample={sample} filter={null} onOpen={onOpen} webgl={() => true} />);
    await waitFor(() => expect(chunk.loaded).toBe(1));
    await act(async () => undefined);
    expect(screen.queryByRole('img')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'orders-db, database' }));
    expect(onOpen).toHaveBeenCalledWith('db-1');
  });
});
