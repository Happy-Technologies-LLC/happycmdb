// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Bar, BarChart, XAxis, YAxis } from 'recharts';

type ActGlobal = typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

let container: HTMLElement;
let root: Root | undefined;
let previousActEnvironment: boolean | undefined;

beforeEach(() => {
  previousActEnvironment = (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  if (root) {
    const mounted = root;
    act(() => mounted.unmount());
    root = undefined;
  }
  container.remove();
  (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  vi.restoreAllMocks();
});

class Boundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <p>fallback-shown</p> : this.props.children;
  }
}

function Thrower(): React.ReactElement {
  throw new Error('boom-sentinel');
}

describe('React runtime', () => {
  it('is React 19', () => {
    expect(React.version.startsWith('19.')).toBe(true);
  });

  it('calls createRoot onCaughtError once for a boundary-caught render error, without console.error', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const onCaughtError = vi.fn();

    root = createRoot(container, { onCaughtError });
    act(() => {
      root!.render(
        <Boundary>
          <Thrower />
        </Boundary>,
      );
    });

    expect(container.textContent).toBe('fallback-shown');
    expect(onCaughtError).toHaveBeenCalledTimes(1);
    const [error, info] = onCaughtError.mock.calls[0];
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('boom-sentinel');
    expect(info).toEqual(expect.objectContaining({ componentStack: expect.any(String) }));
    expect(consoleError).not.toHaveBeenCalled();
  });
});

describe('recharts on React 19', () => {
  const data = [
    { n: 'a', v: 1 },
    { n: 'b', v: 2 },
    { n: 'c', v: 3 },
  ];

  function renderChart(bars: React.ReactNode) {
    root = createRoot(container);
    act(() => {
      root!.render(
        <BarChart width={400} height={300} data={data}>
          <XAxis dataKey="n" />
          <YAxis />
          {bars}
        </BarChart>,
      );
    });
  }

  function expectThreeBarsWithLabels() {
    expect(container.querySelectorAll('.recharts-bar-rectangle')).toHaveLength(3);
    const labels = Array.from(
      container.querySelectorAll('.recharts-xAxis .recharts-cartesian-axis-tick-value'),
    ).map((node) => node.textContent);
    expect(labels).toEqual(['a', 'b', 'c']);
  }

  it('renders a Bar supplied directly as a child', () => {
    renderChart(<Bar dataKey="v" isAnimationActive={false} />);
    expectThreeBarsWithLabels();
  });

  it('renders a Bar supplied through a Fragment', () => {
    renderChart(
      <>
        <Bar dataKey="v" isAnimationActive={false} />
      </>,
    );
    expectThreeBarsWithLabels();
  });
});
