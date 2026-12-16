// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3525: one HashiCorp Vault / OpenBao KV v2 adapter with AppRole auth. One `read` logs in, reads one field, and
 * revokes the short-lived token. Nothing (value, token, role_id, secret_id, URL, response body) leaves this module
 * except the value in a successful result; failures are one of a closed set of reason codes. No retry, no cache.
 *
 * Transport is node:http(s), never global fetch: `agent: false` keeps no socket alive after the call, redirects are not
 * followed, and every request has its own deadline and a response size cap.
 */

import http from 'node:http';
import https from 'node:https';

import { isSecretField, isSecretPath, isVaultMount, vaultAddressUrl } from './secret-ref';

export type VaultReadFailure =
  | 'vault_bad_address'
  | 'vault_unreachable'
  | 'vault_auth_failed'
  | 'vault_forbidden'
  | 'vault_not_found'
  | 'vault_field_missing'
  | 'vault_malformed';

export type VaultReadResult = { ok: true; value: string } | { ok: false; reason: VaultReadFailure };

export interface VaultBindingForRead {
  address: string;
  kvMount: string;
  approleMount: string;
  roleId: string;
  secretId: string;
}

const MAX_BODY_BYTES = 65536;
const MAX_VALUE_CHARS = 16384;
const REVOKE_TIMEOUT_MS = 2000;

type Reply =
  | { kind: 'reply'; status: number; text: string }
  | { kind: 'unreachable' }
  | { kind: 'oversize' };

function send(
  url: URL,
  method: 'GET' | 'POST',
  headers: Record<string, string>,
  body: string | undefined,
  timeoutMs: number
): Promise<Reply> {
  return new Promise<Reply>((resolve) => {
    let settled = false;
    const settle = (reply: Reply, cleanup?: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup?.();
      resolve(reply);
    };
    const requestFn = url.protocol === 'https:' ? https.request : http.request;
    const payload = body === undefined ? undefined : Buffer.from(body, 'utf8');
    let req: http.ClientRequest;
    try {
      req = requestFn(url, {
        method,
        agent: false,
        headers: {
          ...headers,
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) }
            : {}),
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      resolve({ kind: 'unreachable' });
      return;
    }
    req.setTimeout(timeoutMs, () => req.destroy());
    req.on('error', () => settle({ kind: 'unreachable' }));
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          settle({ kind: 'oversize' }, () => res.destroy());
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () =>
        settle({
          kind: 'reply',
          status: res.statusCode ?? 0,
          text: Buffer.concat(chunks).toString('utf8'),
        })
      );
      res.on('error', () => settle({ kind: 'unreachable' }));
      res.on('close', () => settle({ kind: 'unreachable' }));
    });
    req.end(payload);
  });
}

function jsonOf(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export class VaultKvV2Adapter {
  private readonly timeoutMs: number;

  constructor({ timeoutMs = 5000 }: { timeoutMs?: number } = {}) {
    this.timeoutMs = timeoutMs;
  }

  async read(binding: VaultBindingForRead, path: string, field: string): Promise<VaultReadResult> {
    const base = vaultAddressUrl(binding.address);
    if (base === null) {
      return { ok: false, reason: 'vault_bad_address' };
    }
    if (
      !isVaultMount(binding.kvMount) ||
      !isVaultMount(binding.approleMount) ||
      !isSecretPath(path) ||
      !isSecretField(field)
    ) {
      return { ok: false, reason: 'vault_malformed' };
    }
    const root = `${base.origin}${base.pathname.replace(/\/+$/, '')}/v1`;
    let token: string | null = null;
    try {
      const login = await send(
        new URL(`${root}/auth/${binding.approleMount}/login`),
        'POST',
        {},
        JSON.stringify({ role_id: binding.roleId, secret_id: binding.secretId }),
        this.timeoutMs
      );
      if (login.kind === 'oversize') {
        return { ok: false, reason: 'vault_malformed' };
      }
      if (login.kind === 'unreachable') {
        return { ok: false, reason: 'vault_unreachable' };
      }
      if ([400, 403, 404].includes(login.status)) {
        return { ok: false, reason: 'vault_auth_failed' };
      }
      if (login.status !== 200) {
        return { ok: false, reason: 'vault_unreachable' };
      }
      const auth = jsonOf(login.text)?.['auth'];
      const clientToken = isRecord(auth) ? auth['client_token'] : undefined;
      if (typeof clientToken !== 'string' || clientToken === '') {
        return { ok: false, reason: 'vault_malformed' };
      }
      token = clientToken;

      const encoded = path.split('/').map(encodeURIComponent).join('/');
      const read = await send(
        new URL(`${root}/${binding.kvMount}/data/${encoded}`),
        'GET',
        { 'X-Vault-Token': token },
        undefined,
        this.timeoutMs
      );
      if (read.kind === 'oversize') {
        return { ok: false, reason: 'vault_malformed' };
      }
      if (read.kind === 'unreachable') {
        return { ok: false, reason: 'vault_unreachable' };
      }
      if (read.status === 403) {
        return { ok: false, reason: 'vault_forbidden' };
      }
      if (read.status === 404) {
        return { ok: false, reason: 'vault_not_found' };
      }
      if (read.status !== 200) {
        return { ok: false, reason: 'vault_unreachable' };
      }
      const data = jsonOf(read.text)?.['data'];
      const fields = isRecord(data) ? data['data'] : undefined;
      if (!isRecord(fields)) {
        return { ok: false, reason: 'vault_malformed' };
      }
      const value = Object.prototype.hasOwnProperty.call(fields, field) ? fields[field] : undefined;
      if (typeof value !== 'string' || value === '' || value.length > MAX_VALUE_CHARS) {
        return { ok: false, reason: 'vault_field_missing' };
      }
      return { ok: true, value };
    } catch {
      return { ok: false, reason: 'vault_unreachable' };
    } finally {
      if (token !== null) {
        // The outcome is ignored: the token is short-lived and a failed revoke changes nothing for the caller.
        await send(
          new URL(`${root}/auth/token/revoke-self`),
          'POST',
          { 'X-Vault-Token': token },
          '{}',
          REVOKE_TIMEOUT_MS
        ).catch(() => undefined);
      }
    }
  }
}
