// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1448 (AAI S5): read-only client of HIVE's receipts projection (Suite Contracts v2 C6, `GET /v1/projection/receipts`)
 * for one organization's bearer principal. The tenant is the bearer's, never a parameter. It parses only the fields the index
 * stores; every other field of an item (`tenant_id`, `config_digest`, `decision_id`, `tier`, ...) is dropped here.
 * Failures are fixed codes: a raw axios error carries the Authorization header, so none is rethrown or logged.
 * Imports no cmdb package, so the rebuild CLI can load it without the `@cmdb/database` barrel.
 */
import axios, { type AxiosInstance } from 'axios';

export type C6ErrorCode = 'c6_unavailable' | 'c6_unauthenticated' | 'c6_not_found' | 'c6_invalid_response';

export class C6Error extends Error {
  constructor(readonly code: C6ErrorCode) {
    super(code);
    this.name = 'C6Error';
  }
}

/** The stored subset of a C6 receipt item (C6's `signer` is `signed_by` here). */
export interface C6Receipt {
  receipt_id: string;
  request_id: string;
  service_id: string;
  release_digest: string;
  run_id: string;
  outcome_status: string;
  signed_by: string;
  signed_at: string;
}

export interface C6ReceiptPage {
  items: C6Receipt[];
  nextCursor: string | null;
  asOf: string;
}

/**
 * The C6 origin named by server configuration (`HIVE_C6_URL`): an http(s) URL without userinfo, else null (unset or
 * invalid). `new URL` in a try, since `URL.parse` is missing before Node 20.18.
 */
export function c6Origin(raw: string | undefined): string | null {
  let url: URL;
  try {
    url = new URL(raw ?? '');
  } catch {
    return null;
  }
  return (url.protocol === 'https:' || url.protocol === 'http:') && url.username === '' && url.password === '' ? url.origin : null;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const STATUS = /^[a-z_]{1,32}$/;
/** RFC 3339 with a zone, as C6 writes it (UTC); `Date.parse` alone would also accept free-form text. */
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const PAGE_LIMIT = 100;
/** The largest response body read: a page is at most PAGE_LIMIT items, far below this. A larger body is `c6_invalid_response`. */
export const C6_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

function text(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && RFC3339.test(value) && Number.isFinite(Date.parse(value));
}

function parseReceipt(raw: unknown): C6Receipt {
  const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  if (!text(r['receipt_id']) || !text(r['request_id']) || !text(r['service_id']) || !DIGEST.test(String(r['release_digest']))
    || !text(r['run_id']) || !STATUS.test(String(r['outcome_status'])) || !text(r['signer']) || !timestamp(r['signed_at'])) {
    throw new C6Error('c6_invalid_response');
  }
  return {
    receipt_id: r['receipt_id'], request_id: r['request_id'], service_id: r['service_id'],
    release_digest: r['release_digest'] as string, run_id: r['run_id'], outcome_status: r['outcome_status'] as string,
    signed_by: r['signer'], signed_at: r['signed_at'],
  };
}

export class C6Client {
  private readonly http: AxiosInstance;

  constructor(baseUrl: string, token: string, timeoutMs = 15_000) {
    this.http = axios.create({ baseURL: baseUrl, timeout: timeoutMs, maxRedirects: 0, validateStatus: () => true,
      maxContentLength: C6_MAX_RESPONSE_BYTES,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  }

  /**
   * One page of this principal's receipts in C6's append order. `since` is a lower bound on `signed_at` (RFC 3339 UTC);
   * `cursor` continues a listing (C6 binds it to the tenant and expires it after an hour: a 404 on it is
   * `c6_not_found`).
   */
  async listReceipts(options: { since?: string; cursor?: string } = {}): Promise<C6ReceiptPage> {
    const params: Record<string, string | number> = { limit: PAGE_LIMIT };
    if (options.since !== undefined) {
      params['since'] = options.since;
    }
    if (options.cursor !== undefined) {
      params['cursor'] = options.cursor;
    }
    let status: number;
    let data: unknown;
    try {
      ({ status, data } = await this.http.get('/v1/projection/receipts', { params }));
    } catch (error) {
      // `validateStatus` accepts every status, so an axios `ERR_BAD_RESPONSE` without a response is the size bound.
      // The axios error (with its request headers) is dropped here either way.
      const oversized = axios.isAxiosError(error) && error.code === 'ERR_BAD_RESPONSE' && error.response === undefined;
      throw new C6Error(oversized ? 'c6_invalid_response' : 'c6_unavailable');
    }
    if (status === 401 || status === 403) {
      throw new C6Error('c6_unauthenticated');
    }
    if (status === 404) {
      throw new C6Error('c6_not_found');
    }
    if (status >= 500 || status === 429) {
      throw new C6Error('c6_unavailable');
    }
    const body = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    const items = body['items'];
    const asOf = body['as_of'];
    const next = body['next_cursor'] ?? null;
    const nextCursor = typeof next === 'string' && text(next, 1024) ? next : null;
    if (status !== 200 || !Array.isArray(items) || items.length > PAGE_LIMIT
      || (body['next_cursor'] !== null && nextCursor === null) || !timestamp(asOf)) {
      throw new C6Error('c6_invalid_response');
    }
    return { items: items.map(parseReceipt), nextCursor, asOf };
  }
}
