// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useMemo, useRef } from 'react';
import {
  CircleGeometry,
  Color,
  Float32BufferAttribute,
  BufferGeometry,
  Group,
  InstancedMesh,
  LineBasicMaterial,
  LineLoop,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  OrthographicCamera,
  RingGeometry,
  Scene,
  SRGBColorSpace,
  WebGLRenderer,
} from 'three';
import {
  CATEGORY_ORDER,
  ORBIT_CENTER,
  ORBIT_RINGS,
  ORBIT_VIEWBOX,
  isDimmed,
  orbitLayout,
  type Category,
  type EstateSample,
  type OrbitPoint,
} from '@/lib/estate';
import { pickNode, visibleBox } from './orbit-pick';

/** What the scene draws. The scene rebuilds its meshes from this on every `update`. */
export interface OrbitModel {
  sample: EstateSample;
  positions: ReadonlyMap<string, OrbitPoint>;
  filter: Category | null;
}

/** The renderer behind the canvas. The component owns events and picking; the scene owns pixels. */
export interface OrbitScene {
  update(model: OrbitModel): void;
  resize(width: number, height: number): void;
  /** Re-read the design-system tokens (a theme switch) and rebuild. */
  retheme(): void;
  /** Draw one frame with `hovered` highlighted. Called on demand only, there is no animation loop. */
  render(hovered: string | null): void;
  dispose(): void;
}

/** Throws when WebGL cannot start; the component then reports the orbit as unavailable. */
export type OrbitSceneFactory = (canvas: HTMLCanvasElement, tokens: HTMLElement) => OrbitScene;

const CATEGORY_TOKEN: Record<Category, string> = {
  services: '--hh-accent',
  apps: '--hh-indigo',
  data: '--hh-success',
  infra: '--hh-stage-accent',
};

const RING_SEGMENTS = 128;
const DIM_OPACITY = 0.18;

interface Rgba {
  color: Color;
  alpha: number;
}

let probe: CanvasRenderingContext2D | null | undefined;

/**
 * Any CSS colour a token may hold (hex, rgb(a), oklch) as a three.js colour plus alpha, via a 1x1 canvas. A token the
 * page does not define falls back to the canvas's own text colour at `missingAlpha`, so the orbit stays legible
 * instead of turning black or opaque white.
 */
function readToken(host: HTMLElement, name: string, missingAlpha = 1): Rgba {
  const style = getComputedStyle(host);
  const raw = style.getPropertyValue(name).trim();
  if (probe === undefined) {
    probe = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    if (probe) probe.canvas.width = probe.canvas.height = 1;
  }
  const color = new Color();
  if (!probe) return { color, alpha: 1 };
  probe.clearRect(0, 0, 1, 1);
  probe.fillStyle = 'transparent';
  probe.fillStyle = raw || style.color;
  probe.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data;
  color.setRGB(r / 255, g / 255, b / 255, SRGBColorSpace);
  return { color, alpha: raw ? a / 255 : missingAlpha };
}

const lineMaterial = (c: Rgba, opacity: number) =>
  new LineBasicMaterial({
    color: c.color,
    transparent: true,
    opacity: c.alpha * opacity,
    depthTest: false,
  });

const dotMaterial = (opacity: number) =>
  new MeshBasicMaterial({ transparent: opacity < 1, opacity, depthTest: false });

/** y is flipped: the layout is in SVG units (y down), three.js is y up. */
const at = (x: number, y: number): [number, number] => [x, -y];

/** The orbit with three.js: the frozen `orbitLayout` geometry through an orthographic camera, drawn on demand. */
export const createThreeScene: OrbitSceneFactory = (canvas, tokens) => {
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true });
  if (renderer.getContext().isContextLost()) {
    renderer.dispose();
    throw new Error('WebGL context is lost');
  }
  const scene = new Scene();
  const camera = new OrthographicCamera(0, 1, 0, -1, 0.1, 20);
  camera.position.z = 10;
  const world = new Group();
  scene.add(world);
  const hoverRing = new Mesh(
    new RingGeometry(0.78, 1, 40),
    new MeshBasicMaterial({ depthTest: false })
  );
  hoverRing.visible = false;
  hoverRing.renderOrder = 4;
  scene.add(hoverRing);

  let model: OrbitModel | null = null;
  let positions: ReadonlyMap<string, OrbitPoint> = new Map();
  let ready = false;

  const clear = () => {
    for (const child of [...world.children]) {
      world.remove(child);
      const mesh = child as Mesh;
      mesh.geometry.dispose();
      (mesh.material as MeshBasicMaterial).dispose();
    }
  };

  const build = () => {
    clear();
    hoverRing.material.color.copy(readToken(tokens, '--hh-stage-text').color);
    if (!model) return;
    const { sample, filter } = model;
    positions = model.positions;
    const glass = readToken(tokens, '--hh-stage-glass-active', 0.18);

    for (const ring of ORBIT_RINGS) {
      const pts: number[] = [];
      for (let i = 0; i < RING_SEGMENTS; i++) {
        const a = (i / RING_SEGMENTS) * Math.PI * 2;
        pts.push(
          ...at(ORBIT_CENTER.x + Math.cos(a) * ring.rx, ORBIT_CENTER.y + Math.sin(a) * ring.ry),
          0
        );
      }
      const geometry = new BufferGeometry();
      geometry.setAttribute('position', new Float32BufferAttribute(pts, 3));
      const loop = new LineLoop(geometry, lineMaterial(glass, 1));
      loop.renderOrder = 0;
      world.add(loop);
    }

    const segs: number[] = [];
    for (const e of sample.edges) {
      const a = positions.get(e.source);
      const b = positions.get(e.target);
      if (a && b) segs.push(...at(a.x, a.y), 0, ...at(b.x, b.y), 0);
    }
    const edges = new BufferGeometry();
    edges.setAttribute('position', new Float32BufferAttribute(segs, 3));
    const lines = new LineSegments(edges, lineMaterial(glass, filter ? 0.25 : 0.6));
    lines.renderOrder = 1;
    world.add(lines);

    const fill = Object.fromEntries(
      CATEGORY_ORDER.map((c) => [c, readToken(tokens, CATEGORY_TOKEN[c]).color])
    ) as Record<Category, Color>;
    const placed = sample.nodes.filter((n) => positions.has(n.id));
    const dummy = new Object3D();
    for (const dim of [false, true]) {
      const group = placed.filter((n) => isDimmed(n.category, filter) === dim);
      if (group.length === 0) continue;
      const dots = new InstancedMesh(
        new CircleGeometry(1, 24),
        dotMaterial(dim ? DIM_OPACITY : 1),
        group.length
      );
      group.forEach((n, i) => {
        const p = positions.get(n.id) as OrbitPoint;
        dummy.position.set(...at(p.x, p.y), 0);
        dummy.scale.set(p.r, p.r, 1);
        dummy.updateMatrix();
        dots.setMatrixAt(i, dummy.matrix);
        dots.setColorAt(i, fill[n.category]);
      });
      dots.renderOrder = dim ? 2 : 3;
      world.add(dots);
    }
  };

  return {
    update(next) {
      model = next;
      build();
    },
    resize(width, height) {
      const box = visibleBox(width, height);
      camera.left = box.left;
      camera.right = box.right;
      camera.top = -box.top;
      camera.bottom = -box.bottom;
      camera.updateProjectionMatrix();
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setSize(width, height, false);
      ready = true;
    },
    retheme: build,
    render(hovered) {
      if (!ready) return;
      const p = hovered ? positions.get(hovered) : undefined;
      hoverRing.visible = Boolean(p);
      if (p) {
        hoverRing.position.set(...at(p.x, p.y), 0);
        hoverRing.scale.set(p.r + 1.5, p.r + 1.5, 1);
      }
      renderer.render(scene, camera);
    },
    dispose() {
      clear();
      hoverRing.geometry.dispose();
      hoverRing.material.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
};

/**
 * HAP-1952 (N1 option a): the orbit as a three.js canvas on the Stage background, the same dots and rings as the SVG
 * orbit. A click or hover is a hit test over the 2-D layout (`pickNode`), the canvas is drawn on mount, resize, hover,
 * filter and theme changes only, and nothing animates, so `prefers-reduced-motion` has nothing to switch off. Keyboard
 * access (ME16) is a transparent SVG of per-dot buttons over the canvas. `onUnavailable` fires when
 * WebGL cannot start or the context is lost, and the hub then shows the SVG orbit.
 */
export default function OrbitStage({
  sample,
  filter,
  onOpen,
  onUnavailable,
  createScene = createThreeScene,
}: {
  sample: EstateSample;
  filter: Category | null;
  onOpen: (id: string) => void;
  onUnavailable: () => void;
  createScene?: OrbitSceneFactory;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const scene = useRef<OrbitScene | null>(null);
  // The ring shows the dot under the pointer, else the keyboard-focused dot: the two are tracked apart so that
  // leaving the canvas does not clear a focus ring and a blur does not clear a ring the pointer still holds.
  const hover = useRef<string | null>(null);
  const focus = useRef<string | null>(null);
  const open = useRef(onOpen);
  open.current = onOpen;
  const unavailable = useRef(onUnavailable);
  unavailable.current = onUnavailable;

  const positions = useMemo(() => orbitLayout(sample.nodes), [sample.nodes]);
  const names = useMemo(() => new Map(sample.nodes.map((n) => [n.id, n.name])), [sample.nodes]);
  const model = useMemo<OrbitModel>(
    () => ({ sample, positions, filter }),
    [sample, positions, filter]
  );

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    let s: OrbitScene;
    try {
      s = createScene(el, el);
    } catch {
      unavailable.current();
      return;
    }
    scene.current = s;
    const fit = () => {
      const { width, height } = el.getBoundingClientRect();
      if (width > 0 && height > 0) {
        s.resize(width, height);
        s.render(hover.current ?? focus.current);
      }
    };
    const lost = (event: Event) => {
      event.preventDefault();
      unavailable.current();
    };
    el.addEventListener('webglcontextlost', lost);
    const resizer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit);
    resizer?.observe(el);
    const themed = el.closest('[data-theme]');
    const theme =
      themed && typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            s.retheme();
            s.render(hover.current ?? focus.current);
          })
        : null;
    if (themed)
      theme?.observe(themed, { attributes: true, attributeFilter: ['data-theme', 'class'] });
    fit();
    return () => {
      el.removeEventListener('webglcontextlost', lost);
      resizer?.disconnect();
      theme?.disconnect();
      scene.current = null;
      s.dispose();
    };
  }, [createScene]);

  useEffect(() => {
    scene.current?.update(model);
    scene.current?.render(hover.current ?? focus.current);
  }, [model]);

  const pick = (event: { clientX: number; clientY: number }) => {
    const rect = canvas.current?.getBoundingClientRect();
    if (!rect) return null;
    return pickNode(
      positions,
      event.clientX - rect.left,
      event.clientY - rect.top,
      rect.width,
      rect.height
    );
  };
  const draw = () => scene.current?.render(hover.current ?? focus.current);
  const hoverOver = (id: string | null) => {
    const el = canvas.current;
    if (!el || id === hover.current) return;
    hover.current = id;
    el.style.cursor = id ? 'pointer' : '';
    el.title = id ? (names.get(id) ?? '') : '';
    draw();
  };
  const focusOn = (id: string | null) => {
    focus.current = id;
    draw();
  };

  return (
    <div className="relative h-full w-full">
      <canvas
        ref={canvas}
        role="img"
        aria-label="Orbit view of the estate"
        className="block h-full w-full"
        onPointerMove={(event) => hoverOver(pick(event))}
        onPointerLeave={() => hoverOver(null)}
        onClick={(event) => {
          const id = pick(event);
          if (id) open.current(id);
        }}
      />
      {/* ME16: the same per-dot buttons as the SVG orbit, transparent, over the canvas with the same slice fit. They
          take no pointer (the canvas picks), a focused one is drawn with the hover ring, Enter, Space or an
          assistive-technology click opens the CI. */}
      <svg
        role="group"
        aria-label="Orbit view of the estate, keyboard dots"
        viewBox={`0 0 ${ORBIT_VIEWBOX.width} ${ORBIT_VIEWBOX.height}`}
        preserveAspectRatio="xMidYMid slice"
        className="absolute inset-0 h-full w-full"
        style={{ pointerEvents: 'none' }}
      >
        {sample.nodes.map((n) => {
          const p = positions.get(n.id);
          if (!p) return null;
          const openIt = () => open.current(n.id);
          return (
            <g
              key={n.id}
              role="button"
              tabIndex={0}
              aria-label={`${n.name}, ${n.type}`}
              data-ci={n.id}
              className="outline-none"
              onClick={openIt}
              onFocus={() => focusOn(n.id)}
              onBlur={() => focusOn(null)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  openIt();
                }
              }}
            >
              <circle cx={p.x} cy={p.y} r={p.r} fill="transparent" />
            </g>
          );
        })}
      </svg>
    </div>
  );
}
