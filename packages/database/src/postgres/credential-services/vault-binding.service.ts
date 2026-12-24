// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3525: the per-organization Vault binding (credential_vault_bindings, migration 060): where an organization's Vault
 * is, its AppRole, and the path prefix its references must lie under. The AppRole secret_id is stored in the credential AES
 * envelope and leaves this service only through getForResolution, for the resolver. Nothing from a row, an envelope or an
 * error is logged.
 */

import { getEncryptionService, isPathPrefix, isVaultMount, vaultAddressUrl } from '@cmdb/common';
import type { Pool } from 'pg';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ID = 256;
const MAX_SECRET_ID = 1024;
const NO_CONTROL = /^[\u0020-\u007e\u0080-\uffff]*$/;

export const INVALID_VAULT_BINDING = 'Invalid Vault binding';

export interface VaultBindingInput {
  address: string;
  kvMount: string;
  approleMount?: string;
  roleId: string;
  secretId: string;
  pathPrefix: string;
}

/** What the service returns to callers: never the secret_id or its envelope. */
export interface VaultBindingView {
  organizationId: string;
  address: string;
  kvMount: string;
  approleMount: string;
  roleId: string;
  pathPrefix: string;
  updatedAt: Date;
}

export interface VaultBindingForResolution extends VaultBindingView {
  secretId: string;
}

interface BindingRow {
  organization_id: string;
  address: string;
  kv_mount: string;
  approle_mount: string;
  role_id: string;
  secret_id_enc: unknown;
  path_prefix: string;
  updated_at: Date;
}

const VIEW_COLUMNS =
  'organization_id, address, kv_mount, approle_mount, role_id, path_prefix, updated_at';

const toView = (row: BindingRow): VaultBindingView => ({
  organizationId: row.organization_id,
  address: row.address,
  kvMount: row.kv_mount,
  approleMount: row.approle_mount,
  roleId: row.role_id,
  pathPrefix: row.path_prefix,
  updatedAt: row.updated_at,
});

const isToken = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= max && NO_CONTROL.test(value);

export class VaultBindingService {
  constructor(private readonly pool: Pool) {}

  /** Creates or replaces the organization's binding. The error is fixed and value-free. */
  async upsert(
    organizationId: string,
    input: VaultBindingInput,
    actor: string
  ): Promise<VaultBindingView> {
    const approleMount = input.approleMount ?? 'approle';
    if (
      typeof organizationId !== 'string' ||
      !UUID.test(organizationId) ||
      !isToken(actor, MAX_ID) ||
      vaultAddressUrl(input.address) === null ||
      !isVaultMount(input.kvMount) ||
      !isVaultMount(approleMount) ||
      !isToken(input.roleId, MAX_ID) ||
      !isToken(input.secretId, MAX_SECRET_ID) ||
      !isPathPrefix(input.pathPrefix)
    ) {
      throw new Error(INVALID_VAULT_BINDING);
    }
    const envelope = getEncryptionService().encrypt(input.secretId);
    const { rows } = await this.pool.query<BindingRow>(
      `INSERT INTO credential_vault_bindings
         (organization_id, address, kv_mount, approle_mount, role_id, secret_id_enc, path_prefix, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (organization_id) DO UPDATE SET
         address = EXCLUDED.address, kv_mount = EXCLUDED.kv_mount, approle_mount = EXCLUDED.approle_mount,
         role_id = EXCLUDED.role_id, secret_id_enc = EXCLUDED.secret_id_enc, path_prefix = EXCLUDED.path_prefix,
         updated_at = NOW()
       RETURNING ${VIEW_COLUMNS}`,
      [
        organizationId,
        input.address,
        input.kvMount,
        approleMount,
        input.roleId,
        JSON.stringify(envelope),
        input.pathPrefix,
        actor,
      ]
    );
    return toView(rows[0] as BindingRow);
  }

  async get(organizationId: string): Promise<VaultBindingView | null> {
    if (typeof organizationId !== 'string' || !UUID.test(organizationId)) {
      return null;
    }
    const { rows } = await this.pool.query<BindingRow>(
      `SELECT ${VIEW_COLUMNS} FROM credential_vault_bindings WHERE organization_id = $1`,
      [organizationId]
    );
    const first = rows[0];
    return first === undefined ? null : toView(first);
  }

  /**
   * Hard-deletes the organization's binding, the encrypted secret_id with it. True when a row was removed. The AppRole
   * itself is not revoked: it lives in the organization's Vault.
   */
  async delete(organizationId: string): Promise<boolean> {
    if (typeof organizationId !== 'string' || !UUID.test(organizationId)) {
      return false;
    }
    const { rows } = await this.pool.query(
      'DELETE FROM credential_vault_bindings WHERE organization_id = $1 RETURNING organization_id',
      [organizationId]
    );
    return rows.length > 0;
  }

  /**
   * For SecretRefResolver only: the binding with the decrypted secret_id. A missing row is null; so is a row whose envelope
   * does not decrypt or whose stored values no longer satisfy the binding rules. Nothing is logged.
   */
  async getForResolution(organizationId: string): Promise<VaultBindingForResolution | null> {
    if (typeof organizationId !== 'string' || !UUID.test(organizationId)) {
      return null;
    }
    const { rows } = await this.pool.query<BindingRow>(
      `SELECT ${VIEW_COLUMNS}, secret_id_enc FROM credential_vault_bindings WHERE organization_id = $1`,
      [organizationId]
    );
    const row = rows[0];
    if (row === undefined) {
      return null;
    }
    try {
      const secretId = getEncryptionService().decrypt(
        row.secret_id_enc as Parameters<ReturnType<typeof getEncryptionService>['decrypt']>[0]
      );
      if (!isToken(secretId, MAX_SECRET_ID)) {
        return null;
      }
      return { ...toView(row), secretId };
    } catch {
      return null;
    }
  }
}
