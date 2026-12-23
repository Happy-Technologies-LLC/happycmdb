// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1447 (AAI S4): read-only client of HappyHive's service delivery definition read (Suite Contracts v2 C9,
 * `GET /api/v1/delivery-definitions?service_id=`) for one organization's bearer principal. HappyHive takes the tenant
 * from the token, so no organization is named. Only the definition id, the service id and the active release digest are
 * kept. Failures are fixed codes: a raw axios error carries the Authorization header, so none is rethrown or logged.
 */
import axios, { type AxiosInstance } from 'axios';

export type C9ErrorCode = 'c9_unavailable' | 'c9_unauthenticated' | 'c9_not_found' | 'c9_invalid_response';

export class C9Error extends Error {
  constructor(readonly code: C9ErrorCode) {
    super(code);
    this.name = 'C9Error';
  }
}

export interface C9Definition {
  definition_id: string;
  service_id: string;
  /** `release_digest` of the active version; null when no version is active (e.g. retired). */
  release_digest: string | null;
}

/**
 * The HappyHive origin named by server configuration (`HAPPYHIVE_C9_URL`): an http(s) URL without userinfo, else null
 * (unset or invalid). `new URL` in a try, since `URL.parse` is missing before Node 20.18.
 */
export function c9Origin(raw: string | undefined): string | null {
  let url: URL;
  try {
    url = new URL(raw ?? '');
  } catch {
    return null;
  }
  return (url.protocol === 'https:' || url.protocol === 'http:') && url.username === '' && url.password === '' ? url.origin : null;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** 1 to 255 characters, no control character (PostgreSQL cannot store NUL). */
const ID = /^[^\p{Cc}]{1,255}$/u;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The one item of a 200 body; anything else the contract does not allow is refused. */
function parseDefinition(data: unknown): C9Definition {
  const items = record(data) ? data['items'] : null;
  const item: unknown = Array.isArray(items) && items.length === 1 ? items[0] : null;
  if (!record(item)) {
    throw new C9Error('c9_invalid_response');
  }
  const { definition_id, service_id, active_version, versions } = item;
  if (typeof definition_id !== 'string' || !ID.test(definition_id) || typeof service_id !== 'string' || !ID.test(service_id)
    || !Array.isArray(versions) || !versions.every(record)) {
    throw new C9Error('c9_invalid_response');
  }
  const active = versions.filter(version => version['status'] === 'active');
  if (active_version === null && active.length === 0) {
    return { definition_id, service_id, release_digest: null };
  }
  const digest = typeof active_version === 'number' ? active.find(version => version['version'] === active_version)?.['release_digest'] : null;
  if (typeof digest !== 'string' || !DIGEST.test(digest)) {
    throw new C9Error('c9_invalid_response');
  }
  return { definition_id, service_id, release_digest: digest };
}

export class C9Client {
  private readonly http: AxiosInstance;

  constructor(baseUrl: string, token: string, timeoutMs = 15_000) {
    this.http = axios.create({ baseURL: baseUrl, timeout: timeoutMs, maxRedirects: 0, validateStatus: () => true,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  }

  /** The delivery definition of one service, or null when HappyHive holds none (`definition_not_found`). */
  async getDefinition(serviceId: string): Promise<C9Definition | null> {
    let status: number;
    let data: unknown;
    try {
      ({ status, data } = await this.http.get('/api/v1/delivery-definitions', { params: { service_id: serviceId } }));
    } catch {
      throw new C9Error('c9_unavailable'); // the axios error (with its request headers) is dropped here
    }
    if (status === 404 && record(data) && data['code'] === 'definition_not_found') {
      return null;
    }
    if (status === 401 || status === 403) {
      throw new C9Error('c9_unauthenticated');
    }
    if (status === 404) {
      throw new C9Error('c9_not_found');
    }
    if (status === 429 || status >= 500) {
      throw new C9Error('c9_unavailable');
    }
    if (status !== 200) {
      throw new C9Error('c9_invalid_response');
    }
    return parseDefinition(data);
  }
}
