// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1354 (AAI S3a): read-only client of Hive Cell's cell inventory read (Suite Contracts v2 C8, `GET /v1/cell`) for
 * one organization's bearer principal. It parses only the fields the sync stores (brief §4); every other field of the
 * body (`last_seen`, lease data, anything unknown) is neither validated nor kept. Failures are fixed codes: a raw axios
 * error carries the Authorization header, so none is rethrown or logged.
 */
import axios, { type AxiosInstance } from 'axios';

export type C8ErrorCode = 'c8_unavailable' | 'c8_unauthenticated' | 'c8_not_found' | 'c8_invalid_response';

export class C8Error extends Error {
  constructor(readonly code: C8ErrorCode) {
    super(code);
    this.name = 'C8Error';
  }
}

export type C8CellStatus = 'running' | 'suspended' | 'draining';

/** The stored subset of the C8 cell object. */
export interface C8Cell {
  cell_id: string;
  name: string;
  endpoint: string;
  parent_cell_id: string | null;
  enforcement_version: string | number;
  sandbox_image_digest: string | null;
  cell_binary_version: string;
  status: C8CellStatus;
}

/**
 * The C8 origin named by server configuration (`HIVECELL_C8_URL`): an http(s) URL without userinfo, else null (unset
 * or invalid). `new URL` in a try, since `URL.parse` is missing before Node 20.18.
 */
export function c8Origin(raw: string | undefined): string | null {
  let url: URL;
  try {
    url = new URL(raw ?? '');
  } catch {
    return null;
  }
  return (url.protocol === 'https:' || url.protocol === 'http:') && url.username === '' && url.password === '' ? url.origin : null;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

/** An http(s) URL of at most 2048 characters with no userinfo, query or fragment. */
function safeEndpoint(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (url.protocol === 'https:' || url.protocol === 'http:') && url.username === '' && url.password === '' && url.search === ''
    && url.hash === '';
}

function nullableText(value: unknown, max: number): value is string | null {
  return value === null || text(value, max);
}

function versionValue(value: unknown): value is string | number {
  return text(value, 128) || (typeof value === 'number' && Number.isSafeInteger(value));
}

function digestOrNull(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && DIGEST.test(value));
}

function cellStatus(value: unknown): value is C8CellStatus {
  return value === 'running' || value === 'suspended' || value === 'draining';
}

function parseCell(raw: unknown): C8Cell {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new C8Error('c8_invalid_response');
  }
  const { cell_id, name, endpoint, parent_cell_id, enforcement_version, sandbox_image_digest, cell_binary_version, status } =
    raw as Record<string, unknown>;
  if (!text(cell_id, 256) || !text(name, 500) || !safeEndpoint(endpoint) || !nullableText(parent_cell_id, 256)
    || !versionValue(enforcement_version) || !digestOrNull(sandbox_image_digest) || !text(cell_binary_version, 128)
    || !cellStatus(status)) {
    throw new C8Error('c8_invalid_response');
  }
  // Only the allowlist is copied out: `last_seen` and every other field stay behind.
  return { cell_id, name, endpoint, parent_cell_id, enforcement_version, sandbox_image_digest, cell_binary_version, status };
}

export class C8Client {
  private readonly http: AxiosInstance;

  constructor(baseUrl: string, token: string, timeoutMs = 15_000) {
    this.http = axios.create({ baseURL: baseUrl, timeout: timeoutMs, maxRedirects: 0, validateStatus: () => true,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  }

  /** The cell this C8 endpoint answers for (`GET /v1/cell`). */
  async getCell(): Promise<C8Cell> {
    let status: number;
    let data: unknown;
    try {
      ({ status, data } = await this.http.get('/v1/cell'));
    } catch {
      throw new C8Error('c8_unavailable'); // the axios error (with its request headers) is dropped here
    }
    if (status === 401 || status === 403) {
      throw new C8Error('c8_unauthenticated');
    }
    if (status === 404) {
      throw new C8Error('c8_not_found');
    }
    if (status >= 500) {
      throw new C8Error('c8_unavailable');
    }
    if (status !== 200) {
      throw new C8Error('c8_invalid_response');
    }
    return parseCell(data);
  }
}
