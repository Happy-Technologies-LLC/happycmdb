// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-865 (X-29): CPU-bound work over a large CI page runs in short slices so it cannot hold the event loop,
// and with it other organizations' requests, for the whole page.
import { setImmediate as nextTurn } from 'node:timers/promises';

import type { Response } from 'express';

export interface SliceOptions {
  /** Longest synchronous run before yielding to the event loop. */
  budgetMs?: number;
  now?: () => number;
  yieldTurn?: () => Promise<unknown>;
}

const DEFAULT_BUDGET_MS = 2;

/** Returns `after()`: call it once per processed item; it yields when the slice budget has elapsed. */
function slicer(opts: SliceOptions): () => Promise<boolean> {
  const { budgetMs = DEFAULT_BUDGET_MS, now = () => performance.now(), yieldTurn = () => nextTurn() } = opts;
  let sliceStart = now();
  return async () => {
    if (now() - sliceStart < budgetMs) {
      return false;
    }
    await yieldTurn();
    sliceStart = now();
    return true;
  };
}

/** Apply `fn` to each item once, in order, yielding to the event loop whenever the slice budget has elapsed. */
export async function mapInSlices<T, R>(items: readonly T[], fn: (item: T) => R, opts: SliceOptions = {}): Promise<R[]> {
  const after = slicer(opts);
  const out: R[] = [];
  for (const item of items) {
    out.push(fn(item));
    await after();
  }
  return out;
}

/**
 * Send `{ success: true, data: rows, pagination }` as the exact string `JSON.stringify` of that object would give,
 * serializing rows in time slices. `res.send` with a string keeps Express's ETag, conditional GET and charset
 * handling identical to `res.json`. A response destroyed while yielding is dropped without sending.
 */
export async function sendJsonSliced(
  res: Response, rows: readonly unknown[], pagination: unknown, opts: SliceOptions = {},
): Promise<void> {
  const after = slicer(opts);
  const parts: string[] = [];
  for (const row of rows) {
    parts.push(JSON.stringify(row) ?? 'null');
    if (await after() && res.destroyed) {
      return;
    }
  }
  const body = `{"success":true,"data":[${parts.join(',')}],"pagination":${JSON.stringify(pagination)}}`;
  if (res.get('Content-Type') === undefined) {
    res.set('Content-Type', 'application/json');
  }
  res.send(body);
}
