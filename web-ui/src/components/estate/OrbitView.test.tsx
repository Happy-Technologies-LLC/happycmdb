// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-1952: which orbit the hub shows (three.js canvas or SVG), and that a node opens its CI either way.
// jsdom has no WebGL: the three.js renderer is a stub scene behind the real OrbitStage, the real picking and the real
// lazy import. The stub records what it was asked to draw.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { ORBIT_VIEWBOX, buildSample, orbitLayout } from '@/lib/estate';
import type { OrbitScene, OrbitSceneFactory } from './OrbitStage';

const world = vi.hoisted(() => ({ factory: null as null | OrbitSceneFactory }));

vi.mock('./OrbitStage', async () => {
  const real = await vi.importActual<typeof import('./OrbitStage')>('./OrbitStage');
  return {
    default: (props: ComponentProps<typeof real.default>) => (
      <real.default {...props} createScene={world.factory ?? undefined} />
    ),
  };
});

const { OrbitView } = await import('./EstateHub');

const sample = buildSample(
  [
    { id: 'svc-1', name: 'checkout', type: 'service' },
    { id: 'app-1', name: 'payments-api', type: 'application' },
    { id: 'db-1', name: 'orders-db', type: 'database' },
    { id: 'srv-1', name: 'host-1', type: 'server' },
  ],
  []
);
const positions = orbitLayout(sample.nodes);

interface StubScene extends OrbitScene {
  calls: { update: unknown[]; resize: number[][]; render: (string | null)[]; disposed: number };
}
function stubScene(): StubScene {
  const calls = {
    update: [] as unknown[],
    resize: [] as number[][],
    render: [] as (string | null)[],
    disposed: 0,
  };
  return {
    calls,
    update: (m) => calls.update.push(m),
    resize: (w, h) => calls.resize.push([w, h]),
    retheme: () => undefined,
    render: (hovered) => calls.render.push(hovered),
    dispose: () => {
      calls.disposed += 1;
    },
  };
}

// A container exactly the size of the viewBox: one CSS pixel per viewBox unit, so a dot is where the layout says.
const RECT = {
  x: 0,
  y: 0,
  left: 0,
  top: 0,
  right: 0,
  bottom: 0,
  ...ORBIT_VIEWBOX,
  toJSON: () => ({}),
};
let scenes: StubScene[];

beforeEach(() => {
  scenes = [];
  world.factory = () => {
    const s = stubScene();
    scenes.push(s);
    return s;
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue(RECT as DOMRect);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const mount = (over: Partial<ComponentProps<typeof OrbitView>> = {}) => {
  const onOpen = vi.fn();
  render(<OrbitView sample={sample} filter={null} onOpen={onOpen} webgl={() => true} {...over} />);
  return onOpen;
};
const dotAt = (id: string) => {
  const p = positions.get(id);
  if (!p) throw new Error(`no position for ${id}`);
  return { clientX: p.x, clientY: p.y };
};

describe('orbit view: renderer selection', () => {
  it('loads the chunk and swaps the SVG orbit for the canvas when WebGL is available', async () => {
    mount();
    // The SVG orbit is what shows while the chunk loads.
    expect(screen.getByRole('group', { name: 'Orbit view of the estate' })).toBeInTheDocument();
    const canvas = await screen.findByRole('img', { name: /Orbit view of the estate/ });
    expect(canvas.tagName).toBe('CANVAS');
    expect(screen.queryByRole('group', { name: 'Orbit view of the estate' })).toBeNull();
    expect(scenes).toHaveLength(1);
  });

  it('falls back to the SVG orbit when the renderer cannot start', async () => {
    const start = vi.fn(() => {
      throw new Error('Error creating WebGL context.');
    });
    world.factory = start;
    mount();
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('img')).toBeNull());
    expect(screen.getByRole('group', { name: 'Orbit view of the estate' })).toBeInTheDocument();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('falls back to the SVG orbit, and frees the renderer, when the WebGL context is lost', async () => {
    const onOpen = mount();
    const canvas = await screen.findByRole('img');
    const lost = new Event('webglcontextlost', { cancelable: true });
    act(() => {
      canvas.dispatchEvent(lost);
    });
    expect(lost.defaultPrevented).toBe(true);
    expect(
      await screen.findByRole('group', { name: 'Orbit view of the estate' })
    ).toBeInTheDocument();
    expect(scenes[0].calls.disposed).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'host-1, server' }));
    expect(onOpen).toHaveBeenCalledWith('srv-1');
  });
});

describe('orbit view: the canvas orbit', () => {
  it('opens the CI under a click, and nothing for a click on empty space', async () => {
    const onOpen = mount();
    const canvas = await screen.findByRole('img');
    fireEvent.click(canvas, dotAt('db-1'));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith('db-1');
    fireEvent.click(canvas, { clientX: 5, clientY: 5 });
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('sizes the scene to the canvas and draws the sample with the filter', async () => {
    mount({ filter: 'data' });
    await screen.findByRole('img');
    const s = scenes[0];
    expect(s.calls.resize.at(-1)).toEqual([ORBIT_VIEWBOX.width, ORBIT_VIEWBOX.height]);
    expect(s.calls.update.at(-1)).toMatchObject({ filter: 'data', sample });
  });

  it('draws again on hover, once per change of the dot under the pointer, and names the dot', async () => {
    mount();
    const canvas = await screen.findByRole('img');
    const s = scenes[0];
    const before = s.calls.render.length;
    fireEvent.pointerMove(canvas, dotAt('app-1'));
    fireEvent.pointerMove(canvas, dotAt('app-1'));
    expect(s.calls.render.slice(before)).toEqual(['app-1']);
    expect(canvas.title).toBe('payments-api');
    expect(canvas.style.cursor).toBe('pointer');
    fireEvent.pointerLeave(canvas);
    expect(s.calls.render.slice(before)).toEqual(['app-1', null]);
    expect(canvas.title).toBe('');
    expect(canvas.style.cursor).toBe('');
  });

  it('rebuilds the scene content on a filter change without recreating the renderer', async () => {
    const onOpen = vi.fn();
    const { rerender } = render(
      <OrbitView sample={sample} filter={null} onOpen={onOpen} webgl={() => true} />
    );
    await screen.findByRole('img');
    rerender(<OrbitView sample={sample} filter="apps" onOpen={onOpen} webgl={() => true} />);
    expect(scenes).toHaveLength(1);
    expect(scenes[0].calls.update.at(-1)).toMatchObject({ filter: 'apps' });
    expect(scenes[0].calls.disposed).toBe(0);
  });

  it('disposes the renderer when the orbit goes away', async () => {
    mount();
    await screen.findByRole('img');
    cleanup();
    expect(scenes[0].calls.disposed).toBe(1);
  });
});
