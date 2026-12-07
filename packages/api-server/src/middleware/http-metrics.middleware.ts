// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { recordHttpMetrics } from '@cmdb/common';
import type { RequestHandler } from 'express';

const UNMATCHED = 'unmatched';

/** Numeric Content-Length header as a byte count; absent when missing or not a non-negative integer. */
function headerBytes(value: unknown): number | undefined {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^\d+$/.test(text)) {
    return undefined;
  }
  const bytes = Number(text);
  return Number.isSafeInteger(bytes) ? bytes : undefined;
}

/**
 * HAP-865: record `cmdb_http_*` once per finished request. The route label is the declared route template under the
 * lowercased mount prefix, captured when Express assigns `req.route` (the only moment `req.baseUrl` is the enclosing
 * router's mount prefix and holds no raw path value), so `finish` reads neither the URL nor `req.route`. A request
 * no route matched is `unmatched`; one that never finishes (client abort) records nothing.
 */
export function httpMetrics(): RequestHandler {
  return (req, res, next) => {
    const start = performance.now();
    let route: unknown;
    let label: string | undefined;
    Object.defineProperty(req, 'route', {
      configurable: true,
      enumerable: true,
      get: () => route,
      set: (value: unknown) => {
        route = value;
        const path = (value as { path?: unknown } | null | undefined)?.path;
        label = req.baseUrl.toLowerCase() + (typeof path === 'string' ? path : '<pattern>');
      },
    });
    res.once('finish', () => {
      recordHttpMetrics(
        req.method, label ?? UNMATCHED, res.statusCode, (performance.now() - start) / 1000,
        headerBytes(req.headers['content-length']), headerBytes(res.getHeader('content-length')),
      );
    });
    next();
  };
}
