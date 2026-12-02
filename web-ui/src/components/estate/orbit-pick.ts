// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1952: the 2-D side of the WebGL orbit. The orbit draws the frozen geometry of `orbitLayout` (viewBox units)
 * with an orthographic camera, so a click is a plain circle hit test in viewBox space: no raycast, no WebGL state.
 * The fit is the one the SVG orbit uses (`preserveAspectRatio="xMidYMid slice"`), so both renderers agree on where a
 * dot sits for any container size. Pure functions, no three.js import: this module is read by the lazy orbit chunk
 * and by tests, never by the entry chunk.
 */

import { ORBIT_VIEWBOX, type OrbitPoint } from '@/lib/estate';

/** Extra reach around a dot, in CSS pixels, so the small dots of a dense ring stay clickable. */
export const PICK_SLOP_PX = 4;

export interface Fit {
  /** CSS pixels per viewBox unit. */
  scale: number;
  /** Where viewBox (0, 0) lands, in CSS pixels from the container's top-left corner. */
  offsetX: number;
  offsetY: number;
}

/** `xMidYMid slice`: the viewBox covers the container, centred, and the overflow is cropped. */
export function sliceFit(width: number, height: number): Fit {
  const scale = Math.max(width / ORBIT_VIEWBOX.width, height / ORBIT_VIEWBOX.height);
  return {
    scale,
    offsetX: (width - ORBIT_VIEWBOX.width * scale) / 2,
    offsetY: (height - ORBIT_VIEWBOX.height * scale) / 2,
  };
}

/** The part of the viewBox that is visible in a container of this size (what the camera must frame). */
export function visibleBox(width: number, height: number) {
  const { scale, offsetX, offsetY } = sliceFit(width, height);
  return {
    left: -offsetX / scale,
    right: (width - offsetX) / scale,
    top: -offsetY / scale,
    bottom: (height - offsetY) / scale,
  };
}

/** The id of the dot under a pointer, or null. `px`/`py` are CSS pixels from the container's top-left corner. */
export function pickNode(
  positions: ReadonlyMap<string, OrbitPoint>,
  px: number,
  py: number,
  width: number,
  height: number
): string | null {
  if (!(width > 0) || !(height > 0)) return null;
  const { scale, offsetX, offsetY } = sliceFit(width, height);
  const x = (px - offsetX) / scale;
  const y = (py - offsetY) / scale;
  const slop = PICK_SLOP_PX / scale;
  let best: string | null = null;
  let bestGap = Infinity;
  for (const [id, p] of positions) {
    const reach = p.r + slop;
    const d2 = (x - p.x) ** 2 + (y - p.y) ** 2;
    // Nearest edge wins where reaches overlap, so a drawn dot is never shadowed by a neighbour's slop.
    const gap = Math.sqrt(d2) - p.r;
    if (d2 <= reach * reach && gap < bestGap) {
      best = id;
      bestGap = gap;
    }
  }
  return best;
}
