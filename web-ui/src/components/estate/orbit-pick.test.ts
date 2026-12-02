// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-1952: the 2-D hit test and the viewBox fit behind the WebGL orbit. Pure functions, no WebGL.
import { describe, expect, it } from 'vitest';
import { ORBIT_VIEWBOX, type OrbitPoint } from '@/lib/estate';
import { PICK_SLOP_PX, pickNode, sliceFit, visibleBox } from './orbit-pick';

const { width: VW, height: VH } = ORBIT_VIEWBOX;

describe('sliceFit (preserveAspectRatio xMidYMid slice)', () => {
  it('maps the viewBox 1:1 into a container of the same size', () => {
    expect(sliceFit(VW, VH)).toEqual({ scale: 1, offsetX: 0, offsetY: 0 });
  });

  it('covers a wide container and crops the top and bottom evenly', () => {
    const fit = sliceFit(1200, 540); // twice as wide: width decides the scale
    expect(fit.scale).toBe(2);
    expect(fit.offsetX).toBe(0);
    expect(fit.offsetY).toBe((540 - VH * 2) / 2);
    expect(fit.offsetY).toBeLessThan(0);
  });

  it('covers a tall container and crops the sides evenly', () => {
    const fit = sliceFit(300, 1080);
    expect(fit.scale).toBe(2);
    expect(fit.offsetX).toBe((300 - VW * 2) / 2);
    expect(fit.offsetY).toBe(0);
  });
});

describe('visibleBox', () => {
  it('is the whole viewBox when the container has the viewBox aspect ratio', () => {
    const box = visibleBox(VW * 3, VH * 3);
    expect([box.left, box.right, box.top, box.bottom].map(Math.abs)).toEqual([0, VW, 0, VH]);
  });

  it('is centred on the viewBox and narrower than it for a tall container', () => {
    const box = visibleBox(300, 540);
    expect(Math.abs(box.top)).toBe(0);
    expect(box.bottom).toBe(VH);
    expect((box.left + box.right) / 2).toBe(VW / 2);
    expect(box.right - box.left).toBeCloseTo((300 / 540) * VH, 9);
  });
});

describe('pickNode', () => {
  const dots = new Map<string, OrbitPoint>([
    ['a', { x: 100, y: 100, r: 6 }],
    ['b', { x: 300, y: 270, r: 9 }],
  ]);

  it('returns the dot under the pointer', () => {
    expect(pickNode(dots, 100, 100, VW, VH)).toBe('a');
    expect(pickNode(dots, 305, 272, VW, VH)).toBe('b');
  });

  it('returns null away from every dot, and for an empty layout', () => {
    expect(pickNode(dots, 200, 200, VW, VH)).toBeNull();
    expect(pickNode(dots, 0, 0, VW, VH)).toBeNull();
    expect(pickNode(new Map(), 100, 100, VW, VH)).toBeNull();
  });

  it('reaches PICK_SLOP_PX past the drawn edge and no further', () => {
    expect(pickNode(dots, 100 + 6 + PICK_SLOP_PX, 100, VW, VH)).toBe('a');
    expect(pickNode(dots, 100 + 6 + PICK_SLOP_PX + 0.5, 100, VW, VH)).toBeNull();
  });

  it('keeps the slop in pixels when the viewBox is scaled up', () => {
    // 2x: dot a sits at pixel (200, 200) with radius 12; the slop stays 4 px, not 8.
    expect(pickNode(dots, 200 + 12 + PICK_SLOP_PX, 200, VW * 2, VH * 2)).toBe('a');
    expect(pickNode(dots, 200 + 12 + PICK_SLOP_PX + 1, 200, VW * 2, VH * 2)).toBeNull();
  });

  it('follows the cropped fit: a wide container shifts every dot up by the crop', () => {
    const fit = sliceFit(1200, 540);
    const px = 100 * fit.scale + fit.offsetX;
    const py = 100 * fit.scale + fit.offsetY;
    expect(pickNode(dots, px, py, 1200, 540)).toBe('a');
    expect(pickNode(dots, 100 * fit.scale, 100 * fit.scale, 1200, 540)).toBeNull();
  });

  it('picks the nearer edge where two reaches overlap', () => {
    const close = new Map<string, OrbitPoint>([
      ['left', { x: 100, y: 100, r: 3.5 }],
      ['right', { x: 108, y: 100, r: 3.5 }],
    ]);
    expect(pickNode(close, 103, 100, VW, VH)).toBe('left');
    expect(pickNode(close, 105, 100, VW, VH)).toBe('right');
  });

  it('returns null for a container with no size', () => {
    expect(pickNode(dots, 100, 100, 0, 0)).toBeNull();
  });
});
