// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { Request, Response } from 'express';
import { getUnifiedCredentialService, getPostgresClient } from '@cmdb/database';
import {
  UnifiedCredentialInput,
  UnifiedCredentialUpdateInput,
  CredentialMatchContext,
  AuthProtocol,
  CredentialScope,
  logger,
  errorClassFields,
  CredentialProtocolAdapter,
  INVALID_SECRET_REF,
  DuplicateCredentialNameError,
  CredentialInUseError,
  CredentialNotFoundError,
} from '@cmdb/common';
import { ROLE_PERMISSIONS, type AuthenticatedRequest } from '../../auth/types';
import { requestOrganizationId } from '../../middleware/auth.middleware';

/** What every credential read returns instead of the secret. HAP-1227: an update carrying it is refused. */
export const REDACTED_PLACEHOLDER = '***REDACTED***';
export const INVALID_CREDENTIALS_UPDATE = 'Invalid credentials update';

/**
 * HAP-1279 F-1: the pre-HAP-1227 edit dialog spread the placeholder string into {0:'*', 1:'*', ...}. No protocol has an
 * all-digit credential key, and a value made only of '*' is a redaction artefact, so either refuses an update. Keys are
 * checked at the top level (where the spread landed); star-only values at any depth.
 */
const INDEX_KEY = /^(0|[1-9]\d*)$/;
const STAR_ONLY = /^\*+$/;
const holdsStarOnly = (value: unknown): boolean =>
  typeof value === 'string' ? STAR_ONLY.test(value) : value !== null && typeof value === 'object' && Object.values(value).some(holdsStarOnly);
export const isRedactionArtefact = (credentials: Record<string, unknown>): boolean =>
  Object.keys(credentials).some((k) => INDEX_KEY.test(k)) || holdsStarOnly(credentials);
/** HAP-1613: CredentialCRUDService's refusal code for the happylab-c4 tag; the body names the rule only (no input echo). */
const C4_PRINCIPAL_ADMIN_REQUIRED = 'c4_principal_admin_required';
const C4_REFUSAL = {
  success: false, error: 'Forbidden', code: C4_PRINCIPAL_ADMIN_REQUIRED,
  message: 'Only organization admins may manage the happylab-c4 credential tag',
};
/** HAP-1448: the same rule for the hive-c6 tag. */
const HIVE_C6_PRINCIPAL_ADMIN_REQUIRED = 'hive_c6_principal_admin_required';
const HIVE_C6_REFUSAL = {
  success: false, error: 'Forbidden', code: HIVE_C6_PRINCIPAL_ADMIN_REQUIRED,
  message: 'Only organization admins may manage the hive-c6 credential tag',
};
/** HAP-1354: the same rule for the hivecell-c8 tag. */
const HIVECELL_C8_PRINCIPAL_ADMIN_REQUIRED = 'hivecell_c8_principal_admin_required';
const HIVECELL_C8_REFUSAL = {
  success: false, error: 'Forbidden', code: HIVECELL_C8_PRINCIPAL_ADMIN_REQUIRED,
  message: 'Only organization admins may manage the hivecell-c8 credential tag',
};
/** HAP-1447: the same rule for the happyhive-c9 tag. */
const HAPPYHIVE_C9_PRINCIPAL_ADMIN_REQUIRED = 'happyhive_c9_principal_admin_required';
const HAPPYHIVE_C9_REFUSAL = {
  success: false, error: 'Forbidden', code: HAPPYHIVE_C9_PRINCIPAL_ADMIN_REQUIRED,
  message: 'Only organization admins may manage the happyhive-c9 credential tag',
};

/** SQLSTATE of a pg error, if it carries one. */
const sqlState = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
// ON DELETE RESTRICT refusal: 23503 (foreign_key_violation, PostgreSQL <= 16), 23001 (restrict_violation, PostgreSQL 18, PGlite)
const isRestrictRefusal = (error: unknown): boolean => sqlState(error) === '23503' || sqlState(error) === '23001';

/** HAP-1734: a duplicate name is the typed service error or a raw unique violation (23505); never message text. */
const isDuplicateName = (error: unknown): boolean =>
  error instanceof DuplicateCredentialNameError || sqlState(error) === '23505';

/** The only text echoed is the request's own `name`, already limited by the route validator to a 1-255 character string. */
const duplicateNameMessage = (req: Request): string => {
  const name = (req.body as { name?: unknown } | undefined)?.name;
  return typeof name === 'string'
    ? `Credential with name '${name}' already exists for this user`
    : 'Credential name already exists for this user';
};

/**
 * Unified Credential Controller
 * Handles REST API requests for managing protocol-based credentials
 */
export class UnifiedCredentialController {
  private credentialService: ReturnType<typeof getUnifiedCredentialService>;

  constructor() {
    this.credentialService = getUnifiedCredentialService(getPostgresClient().pool);
  }
  private owner(req: Request): [string, string] {
    const userId = (req as AuthenticatedRequest).user?._userId;
    if (!userId) throw new Error('Verified credential owner required');
    return [userId, requestOrganizationId(req)];
  }
  /** HAP-1613: the effective role (an API key is already downgraded to it) decides who may manage the C4 principal tag. */
  private isOrgAdmin(req: Request): boolean {
    const role = (req as AuthenticatedRequest).user?._role;
    return role !== undefined && ROLE_PERMISSIONS[role]?.includes('admin') === true;
  }
  private refusedPrincipalTag(error: unknown, res: Response): boolean {
    const code = (error as { code?: unknown } | null)?.code;
    const body = code === C4_PRINCIPAL_ADMIN_REQUIRED ? C4_REFUSAL
      : code === HIVE_C6_PRINCIPAL_ADMIN_REQUIRED ? HIVE_C6_REFUSAL
      : code === HIVECELL_C8_PRINCIPAL_ADMIN_REQUIRED ? HIVECELL_C8_REFUSAL
      : code === HAPPYHIVE_C9_PRINCIPAL_ADMIN_REQUIRED ? HAPPYHIVE_C9_REFUSAL : null;
    if (body !== null) {
      res.status(403).json(body);
    }
    return body !== null;
  }

  /**
   * POST /api/v1/credentials - Create credential
   */
  async create(req: Request, res: Response): Promise<void> {
    try {
      const input: UnifiedCredentialInput = req.body;
      const [createdBy, organizationId] = this.owner(req);
      const credential = await this.credentialService.create(input, createdBy, organizationId, this.isOrgAdmin(req));

      // Redact sensitive credentials before returning
      const safeCredential = {
        ...credential,
        credentials: REDACTED_PLACEHOLDER,
      };

      res.status(201).json({
        success: true,
        data: safeCredential,
        message: 'Credential created successfully',
      });
    } catch (error) {
      if (this.refusedPrincipalTag(error, res)) {
        return;
      }
      // HAP-3525: the CRUD service refuses a malformed secret_ref (any protocol); same fixed, value-free 400 as the route rule.
      if (error instanceof Error && error.message === INVALID_SECRET_REF) {
        res.status(400).json({ _success: false, _error: 'Validation Error', _message: INVALID_SECRET_REF });
        return;
      }
      logger.error('Error creating credential', { error: errorClassFields(error) });

      // Check for duplicate name error
      if (isDuplicateName(error)) {
        res.status(409).json({
          success: false,
          error: 'Conflict',
          message: duplicateNameMessage(req),
        });
        return;
      }

      res.status(500).json({
        success: false,
        error: 'Failed to create credential',
        message: 'Internal error',
      });
    }
  }

  /**
   * GET /api/v1/credentials - List credentials (summaries only, no sensitive data)
   */
  async list(req: Request, res: Response): Promise<void> {
    try {
      const filters = {
        protocol: req.query['protocol'] as AuthProtocol | undefined,
        scope: req.query['scope'] as CredentialScope | undefined,
        category: req.query['category'] as 'discovery' | 'connector' | undefined,
        search: req.query['search'] as string | undefined,
        tags: req.query['tags'] ? (req.query['tags'] as string).split(',') : undefined,
        created_by: req.query['created_by'] as string | undefined,
        limit: req.query['limit'] ? parseInt(req.query['limit'] as string, 10) : undefined,
        offset: req.query['offset'] ? parseInt(req.query['offset'] as string, 10) : undefined,
      };

      const { data, total } = await this.credentialService.list(...this.owner(req), filters);

      res.status(200).json({
        success: true,
        data,
        count: data.length,
        total,
      });
    } catch (error) {
      logger.error('Error listing credentials', { error: errorClassFields(error) });
      res.status(500).json({
        success: false,
        error: 'Failed to list credentials',
        message: 'Internal error',
      });
    }
  }

  /**
   * GET /api/v1/credentials/:id - Get credential by ID
   * Only the credential's verified owner and organization can read it.
   */
  async getById(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      if (!id) {
        res.status(400).json({
          success: false,
          error: 'Bad Request',
          message: 'Credential ID is required',
        });
        return;
      }

      const credential = await this.credentialService.getById(id, ...this.owner(req));

      if (!credential) {
        res.status(404).json({
          success: false,
          error: 'Not Found',
          message: 'Credential not found',
        });
        return;
      }

      // Never expose decrypted credential material on API reads.
      const safeCredential = {
        ...credential,
        credentials: REDACTED_PLACEHOLDER,
      };

      res.status(200).json({
        success: true,
        data: safeCredential,
      });
    } catch (error) {
      logger.error('Error getting credential', { error: errorClassFields(error), id: req.params['id'] });
      res.status(500).json({
        success: false,
        error: 'Failed to get credential',
        message: 'Internal error',
      });
    }
  }

  /**
   * PUT /api/v1/credentials/:id - Update credential
   */
  async update(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      if (!id) {
        res.status(400).json({
          success: false,
          error: 'Bad Request',
          message: 'Credential ID is required',
        });
        return;
      }

      const input: UnifiedCredentialUpdateInput = req.body;

      const credential = await this.credentialService.update(id, input, ...this.owner(req), this.isOrgAdmin(req));

      // Redact sensitive credentials before returning
      const safeCredential = {
        ...credential,
        credentials: REDACTED_PLACEHOLDER,
      };

      res.status(200).json({
        success: true,
        data: safeCredential,
        message: 'Credential updated successfully',
      });
    } catch (error) {
      if (this.refusedPrincipalTag(error, res)) {
        return;
      }
      // HAP-444 K1: the CRUD service refuses an invalid SSH port against the stored protocol; same fixed, value-free 400 as the route rule.
      if (error instanceof Error && error.message === CredentialProtocolAdapter.INVALID_SSH_PORT) {
        res.status(400).json({ _success: false, _error: 'Validation Error', _message: CredentialProtocolAdapter.INVALID_SSH_PORT });
        return;
      }
      // HAP-3525: only reachable for a row the caller owns (the service never checks a missing or foreign id), so it discloses nothing.
      if (error instanceof Error && error.message === INVALID_SECRET_REF) {
        res.status(400).json({ _success: false, _error: 'Validation Error', _message: INVALID_SECRET_REF });
        return;
      }
      logger.error('Error updating credential', { error: errorClassFields(error), id: req.params['id'] });

      // Typed only: an unrelated error whose text contains 'not found' stays a 500
      if (error instanceof CredentialNotFoundError) {
        res.status(404).json({
          success: false,
          error: 'Not Found',
          message: 'Credential not found',
        });
        return;
      }

      // Check for duplicate name error
      if (isDuplicateName(error)) {
        res.status(409).json({
          success: false,
          error: 'Conflict',
          message: duplicateNameMessage(req),
        });
        return;
      }

      res.status(500).json({
        success: false,
        error: 'Failed to update credential',
        message: 'Internal error',
      });
    }
  }

  /**
   * DELETE /api/v1/credentials/:id - Delete credential
   */
  async delete(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      if (!id) {
        res.status(400).json({
          success: false,
          error: 'Bad Request',
          message: 'Credential ID is required',
        });
        return;
      }

      await this.credentialService.delete(id, ...this.owner(req), this.isOrgAdmin(req));

      res.status(204).send();
    } catch (error) {
      if (this.refusedPrincipalTag(error, res)) {
        return;
      }
      logger.error('Error deleting credential', { error: errorClassFields(error), id: req.params['id'] });

      // Typed only: an unrelated error whose text contains 'not found' stays a 500
      if (error instanceof CredentialNotFoundError) {
        res.status(404).json({
          success: false,
          error: 'Not Found',
          message: 'Credential not found',
        });
        return;
      }

      // Check for in-use error
      if (error instanceof CredentialInUseError || isRestrictRefusal(error)) {
        res.status(409).json({
          success: false,
          error: 'Conflict',
          message: error instanceof CredentialInUseError
            ? error.clientMessage
            : 'Cannot delete credential: it is currently in use',
        });
        return;
      }

      res.status(500).json({
        success: false,
        error: 'Failed to delete credential',
        message: 'Internal error',
      });
    }
  }

  /**
   * POST /api/v1/credentials/:id/validate - Validate credential
   */
  async validate(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      if (!id) {
        res.status(400).json({
          success: false,
          error: 'Bad Request',
          message: 'Credential ID is required',
        });
        return;
      }

      const result = await this.credentialService.validate(id, ...this.owner(req));
      if (result === null) {
        res.status(404).json({ success: false, error: 'Not Found', message: 'Credential not found' });
        return;
      }

      res.status(200).json({
        success: true,
        data: result,
      });
    } catch (error) {
      logger.error('Error validating credential', { error: errorClassFields(error), id: req.params['id'] });
      res.status(500).json({
        success: false,
        error: 'Failed to validate credential',
        message: 'Internal error',
      });
    }
  }

  /**
   * POST /api/v1/credentials/match - Find best matching credential
   */
  async match(req: Request, res: Response): Promise<void> {
    try {
      const context: CredentialMatchContext = req.body;

      const result = await this.credentialService.findBestMatch(context, ...this.owner(req));

      if (!result) {
        res.status(404).json({
          success: false,
          error: 'Not Found',
          message: 'No matching credential found for the given context',
        });
        return;
      }

      // Redact sensitive credentials before returning
      const safeResult = {
        ...result,
        credential: {
          ...result.credential,
          credentials: REDACTED_PLACEHOLDER,
        },
      };

      res.status(200).json({
        success: true,
        data: safeResult,
      });
    } catch (error) {
      logger.error('Error matching credentials', { error: errorClassFields(error) });
      res.status(500).json({
        success: false,
        error: 'Failed to match credentials',
        message: 'Internal error',
      });
    }
  }

  /**
   * POST /api/v1/credentials/rank - Rank all credentials by match
   */
  async rank(req: Request, res: Response): Promise<void> {
    try {
      const context: CredentialMatchContext = req.body;

      const results = await this.credentialService.rankCredentials(context, ...this.owner(req));

      // Redact sensitive credentials before returning
      const safeResults = results.map((result) => ({
        ...result,
        credential: {
          ...result.credential,
          credentials: REDACTED_PLACEHOLDER,
        },
      }));

      res.status(200).json({
        success: true,
        data: safeResults,
        count: safeResults.length,
      });
    } catch (error) {
      logger.error('Error ranking credentials', { error: errorClassFields(error) });
      res.status(500).json({
        success: false,
        error: 'Failed to rank credentials',
        message: 'Internal error',
      });
    }
  }

}
