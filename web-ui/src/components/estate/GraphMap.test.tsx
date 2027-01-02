// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { cleanup, render } from '@testing-library/react';
import type { Core, CytoscapeOptions } from 'cytoscape';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GraphMap } from './GraphMap';

const graphs = vi.hoisted(() => [] as Core[]);

// happy-dom has no canvas: the real Cytoscape and its style parser run, without the renderer.
vi.mock('cytoscape', async (importOriginal) => {
  const real = (await importOriginal<{ default: (options: CytoscapeOptions) => Core }>()).default;
  return {
    default: (options: CytoscapeOptions) => {
      const graph = real({ ...options, container: undefined, headless: true, styleEnabled: true });
      graphs.push(graph);
      return graph;
    },
  };
});

const sample = {
  nodes: [
    { id: 'a', name: 'test-a', type: 'server', category: 'infra' as const },
    { id: 'b', name: 'test-b', type: 'database', category: 'data' as const },
  ],
  edges: [{ source: 'a', target: 'b', type: 'DEPENDS_ON' }],
};

// The host takes the token from a stylesheet rule, as the Stage's `.hh-theme` rule gives it in the app.
function declare(value: string): void {
  const style = document.createElement('style');
  style.textContent = `[role="img"] { --hh-stage-glass-active: ${value}; }`;
  document.head.append(style);
}

afterEach(() => {
  cleanup();
  graphs.length = 0;
  document.head.querySelectorAll('style').forEach((style) => style.remove());
});

describe('GraphMap edges', () => {
  // The forms one translucent DS token takes in a build (hex from one minifier, rgba() from the other), and an opaque one.
  it.each([
    ['#ffffff2e', 'rgb(255,255,255)', 0.18],
    ['#fff3', 'rgb(255,255,255)', 0.2],
    ['rgba(255, 255, 255, .18)', 'rgb(255,255,255)', 0.18],
    ['#a9defd', 'rgb(169,222,253)', 1],
  ])('draws --hh-stage-glass-active %s with its colour and opacity', (value, color, opacity) => {
    declare(value);
    render(<GraphMap sample={sample} filter={null} onOpen={() => {}} />);
    const edge = graphs[0]!.edges()[0]!;
    expect(edge.style('line-color')).toBe(color);
    expect(edge.numericStyle('line-opacity')).toBeCloseTo(opacity, 2);
  });
});
