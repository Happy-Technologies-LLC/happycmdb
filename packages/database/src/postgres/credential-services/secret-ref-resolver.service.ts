// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3525: resolves a `secret_ref` discovery credential to its secret at use time, from the organization's own Vault
 * (KV v2 / OpenBao, AppRole). A library for a collector to call: the value exists only in the returned object (no cache,
 * no field holds it), every use is audited without the value before it is returned, and every failure is the same
 * job-visible `credential_unresolved`; the reason goes to the audit row only. Logging: fixed codes only.
 */

import { logger, pathWithinPrefix, VaultKvV2Adapter, type VaultReadResult } from '@cmdb/common';
import type { Pool } from 'pg';

import {
  CredentialCRUDService,
  type DiscoveryCredentialProtocol,
  type SecretRefCredentialRead,
} from './crud.service';
import { VaultBindingService } from './vault-binding.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_CONTROL = /^[\u0020-\u007e\u0080-\uffff]*$/;

export const CREDENTIAL_UNRESOLVED = 'credential_unresolved';

export interface SecretRefResolveInput {
  credentialId: string;
  organizationId: string;
  collector: string;
  target: string;
}

export type SecretRefResolution =
  | { ok: true; protocol: DiscoveryCredentialProtocol; credentials: Record<string, unknown> }
  | { ok: false; code: typeof CREDENTIAL_UNRESOLVED };

const UNRESOLVED: SecretRefResolution = { ok: false, code: CREDENTIAL_UNRESOLVED };

const isLabel = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= 256 && NO_CONTROL.test(value);

type ParsedRef = Extract<SecretRefCredentialRead, { kind: 'secret_ref' }>;

export class SecretRefResolver {
  private readonly credentials: CredentialCRUDService;
  private readonly bindings: VaultBindingService;

  constructor(
    private readonly pool: Pool,
    private readonly adapter: Pick<VaultKvV2Adapter, 'read'> = new VaultKvV2Adapter()
  ) {
    this.credentials = new CredentialCRUDService(pool);
    this.bindings = new VaultBindingService(pool);
  }

  async resolve(input: SecretRefResolveInput): Promise<SecretRefResolution> {
    const { credentialId, organizationId, collector, target } =
      input ?? ({} as SecretRefResolveInput);
    if (
      !UUID.test(String(credentialId)) ||
      !UUID.test(String(organizationId)) ||
      !isLabel(collector) ||
      !isLabel(target)
    ) {
      logger.warn('Secret reference refused', {
        code: CREDENTIAL_UNRESOLVED,
        reason: 'invalid_input',
      });
      return UNRESOLVED;
    }
    const attribution = { credentialId, organizationId, collector, target };
    try {
      return await this.resolveChecked(attribution);
    } catch {
      // Dropped: an error here can carry a query parameter, a response or a value. The use is still audited.
      await this.audit(attribution, null, 'internal_error');
      return UNRESOLVED;
    }
  }

  private async resolveChecked(attribution: SecretRefResolveInput): Promise<SecretRefResolution> {
    const { credentialId, organizationId } = attribution;
    const stored = await this.credentials.readSecretRefCredential(credentialId, organizationId);
    if (stored.kind !== 'secret_ref') {
      const reason = {
        none: 'no_credential',
        not_secret_ref: 'not_secret_ref',
        malformed: 'malformed_ref',
      }[stored.kind];
      return this.refuse(attribution, null, reason);
    }
    const binding = await this.bindings.getForResolution(organizationId);
    if (binding === null) {
      const present = (await this.bindings.get(organizationId)) !== null;
      return this.refuse(attribution, stored, present ? 'binding_unusable' : 'no_binding');
    }
    // Tenant isolation, first wall: refused before any network call. Vault's per-tenant AppRole policy is the second.
    if (!pathWithinPrefix(stored.ref.path, binding.pathPrefix)) {
      return this.refuse(attribution, stored, 'path_outside_prefix');
    }
    const read: VaultReadResult = await this.adapter.read(
      binding,
      stored.ref.path,
      stored.ref.field
    );
    // `=== false`, not `!read.ok`: api-server's tsconfig.scripts.json (build:tenant-fixture) compiles this file with
    // strictNullChecks off, where `!read.ok` does not narrow the union.
    if (read.ok === false) {
      return this.refuse(attribution, stored, read.reason);
    }
    // Audit is part of the use: the value is returned only after the `resolved` row is committed.
    if (!(await this.audit(attribution, stored, null))) {
      logger.error('Secret reference audit failed', { code: CREDENTIAL_UNRESOLVED });
      return UNRESOLVED;
    }
    const secret =
      stored.protocol === 'ssh_key' ? { private_key: read.value } : { password: read.value };
    return {
      ok: true,
      protocol: stored.protocol,
      credentials: {
        username: stored.username,
        ...(stored.port === undefined ? {} : { port: stored.port }),
        ...secret,
      },
    };
  }

  private async refuse(
    attribution: SecretRefResolveInput,
    stored: ParsedRef | null,
    reason: string
  ): Promise<SecretRefResolution> {
    logger.warn('Secret reference unresolved', { code: CREDENTIAL_UNRESOLVED, reason });
    await this.audit(attribution, stored, reason);
    return UNRESOLVED;
  }

  /** Appends the audit row; false when it could not be written. Never throws, never logs the error. */
  private async audit(
    attribution: SecretRefResolveInput,
    stored: ParsedRef | null,
    reason: string | null
  ): Promise<boolean> {
    try {
      await this.pool.query(
        `INSERT INTO credential_secret_ref_events
           (organization_id, credential_id, provider, path, field, collector, target, outcome, reason_code)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          attribution.organizationId,
          attribution.credentialId,
          stored?.ref.provider ?? null,
          stored?.ref.path ?? null,
          stored?.ref.field ?? null,
          attribution.collector,
          attribution.target,
          reason === null ? 'resolved' : 'unresolved',
          reason,
        ]
      );
      return true;
    } catch {
      logger.error('Secret reference audit failed', { code: 'audit_unavailable' });
      return false;
    }
  }
}
