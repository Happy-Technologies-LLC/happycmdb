// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3609: the caller's organization's Vault binding. The organization is the token's, never the request's. The
 * secret_id is write-only: no response or log line carries it, and errors are fixed text.
 */

import { logger, tenantVaultAddressUrl } from '@cmdb/common';
import { getPostgresClient, INVALID_VAULT_BINDING, VaultBindingService, type VaultBindingInput } from '@cmdb/database';
import type { Request, Response } from 'express';

import { requestOrganizationId, type AuthenticatedRequest } from '../../middleware/auth.middleware';

const BODY_KEYS: ReadonlySet<string> = new Set([
  'address',
  'kvMount',
  'approleMount',
  'roleId',
  'secretId',
  'pathPrefix',
]);

/**
 * The body when it has only the binding's keys, all strings, and an address a tenant may store; VaultBindingService
 * checks which are required and their formats.
 */
function bindingInput(body: unknown): VaultBindingInput | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return null;
  }
  if (!Object.entries(body).every(([key, value]) => BODY_KEYS.has(key) && typeof value === 'string')) {
    return null;
  }
  const input = body as VaultBindingInput;
  return tenantVaultAddressUrl(input.address) === null ? null : input;
}

const invalid = (res: Response): void => {
  res.status(400).json({ success: false, error: 'Bad Request', message: INVALID_VAULT_BINDING });
};

const notFound = (res: Response): void => {
  res.status(404).json({ success: false, error: 'Not Found', message: 'Vault binding not found' });
};

/** The error code only: a constraint failure's message and detail quote the row. */
const failed = (res: Response, error: unknown): void => {
  const code = (error as { code?: unknown } | null)?.code;
  logger.error('Vault binding request failed', { code: typeof code === 'string' ? code : 'unknown' });
  res.status(500).json({ success: false, error: 'Internal Server Error', message: 'Vault binding request failed' });
};

const actorOf = (req: Request): string | undefined => (req as AuthenticatedRequest).user?._userId;

/** Per request: nothing is opened when server.ts imports the router. */
const bindings = (): VaultBindingService => new VaultBindingService(getPostgresClient().pool);

export class VaultBindingController {
  /** PUT /api/v1/vault-binding - create or replace */
  put = async (req: Request, res: Response): Promise<void> => {
    const input = bindingInput(req.body);
    if (input === null) {
      invalid(res);
      return;
    }
    try {
      const organizationId = requestOrganizationId(req);
      const actor = actorOf(req) ?? '';
      const view = await bindings().upsert(organizationId, input, actor);
      logger.info('Vault binding saved', { actor, organizationId });
      res.status(200).json({ success: true, data: view });
    } catch (error) {
      if (error instanceof Error && error.message === INVALID_VAULT_BINDING) {
        invalid(res);
        return;
      }
      failed(res, error);
    }
  };

  /** GET /api/v1/vault-binding */
  get = async (req: Request, res: Response): Promise<void> => {
    try {
      const view = await bindings().get(requestOrganizationId(req));
      if (view === null) {
        notFound(res);
        return;
      }
      res.status(200).json({ success: true, data: view });
    } catch (error) {
      failed(res, error);
    }
  };

  /** DELETE /api/v1/vault-binding */
  delete = async (req: Request, res: Response): Promise<void> => {
    try {
      const organizationId = requestOrganizationId(req);
      if (!(await bindings().delete(organizationId))) {
        notFound(res);
        return;
      }
      logger.info('Vault binding deleted', { actor: actorOf(req), organizationId });
      res.status(204).end();
    } catch (error) {
      failed(res, error);
    }
  };
}
