// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Unified Credential & Credential Set Routes. server.ts authenticates all
 * /api/v1 requests before this router. The OAuth endpoints refuse all
 * authenticated callers before any credential or OAuth storage access.
 * Other paths require the verified organization and owner.
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import Joi from 'joi';
import { CredentialProtocolAdapter, INVALID_SECRET_REF, parseSecretRefCredentials, MAX_AFFINITY_ITEMS, MAX_HOSTNAME_LENGTH, MAX_IPV4_LENGTH, MAX_NETWORK_LENGTH } from '@cmdb/common';
import { UnifiedCredentialController, REDACTED_PLACEHOLDER, INVALID_CREDENTIALS_UPDATE, isRedactionArtefact } from '../controllers/unified-credential.controller';
import { CredentialSetController } from '../controllers/credential-set.controller';
import { validateRequest, validateOptional } from '../middleware/validation.middleware';
import { auditMiddleware } from '../../middleware/audit.middleware';
import { getAuthMiddleware } from '../../auth/auth-bootstrap';
import type { AuthenticatedRequest } from '../../auth/types';

export const unifiedCredentialRoutes = Router();
const credentialController = new UnifiedCredentialController();
const credentialSetController = new CredentialSetController();
const authMiddleware = getAuthMiddleware();

// Apply audit middleware to all routes
unifiedCredentialRoutes.use(auditMiddleware);
// Refuse OAuth uniformly for every authenticated caller. The substrate's
// state/token stores are not tenant-scoped; no ID lookup or state handling here.
const refuseOAuth = (_req: Request, res: Response): void => {
  res.status(403).json({ success: false, error: 'Forbidden', message: 'Credential OAuth is unavailable' });
};
unifiedCredentialRoutes.post('/credentials/:id/oauth/authorize', refuseOAuth);
unifiedCredentialRoutes.get('/credentials/oauth/callback', refuseOAuth);
// All credential and credential-set paths use the freshly resolved identity
// organization; client-supplied filters/headers never establish tenancy.
unifiedCredentialRoutes.use(['/credentials', '/credential-sets'], authMiddleware.requireOrganization());
unifiedCredentialRoutes.use(['/credentials', '/credential-sets'], (req: Request, res: Response, next: NextFunction) => {
  const userId = (req as AuthenticatedRequest).user?._userId;
  if (typeof userId !== 'string' || userId.length === 0) {
    res.status(403).json({ success: false, error: 'Forbidden', message: 'Verified credential owner required' });
    return;
  }
  if ((req as AuthenticatedRequest).user?._role === 'agent') {
    res.status(403).json({ success: false, error: 'Forbidden', message: 'Credential management requires a human user' });
    return;
  }
  next();
});

// =============================================================================
// VALIDATION SCHEMAS
// =============================================================================

/**
 * Auth Protocol validation
 */
const authProtocolSchema = Joi.string().valid(
  'oauth2',
  'api_key',
  'basic',
  'bearer',
  'aws_iam',
  'azure_sp',
  'gcp_sa',
  'ssh_key',
  'ssh_password',
  'certificate',
  'kerberos',
  'snmp_v2c',
  'snmp_v3',
  'winrm'
);

/**
 * Credential Scope validation
 */
const credentialScopeSchema = Joi.string().valid(
  'cloud_provider',
  'ssh',
  'api',
  'network',
  'database',
  'container',
  'universal'
);

/**
 * Credential Affinity schema
 */
const credentialAffinitySchema = Joi.object({
  networks: Joi.array().items(Joi.string().max(MAX_NETWORK_LENGTH)).max(MAX_AFFINITY_ITEMS).optional(),
  hostname_patterns: Joi.array().items(Joi.string().max(MAX_HOSTNAME_LENGTH)).max(MAX_AFFINITY_ITEMS).optional(),
  os_types: Joi.array().items(Joi.string()).optional(),
  device_types: Joi.array().items(Joi.string()).optional(),
  environments: Joi.array().items(Joi.string()).optional(),
  cloud_providers: Joi.array().items(Joi.string()).optional(),
  priority: Joi.number().integer().min(1).max(10).optional(),
});

/** HAP-1233: the optional Description may be blank (the form sends ''); the services store a blank as NULL, and an edit with a blank clears it. */
const descriptionSchema = Joi.string().trim().allow('').max(1000).optional();

/** HAP-444 K1: the shared SSH port rule; absent stays allowed (= 22). A bare fixed Error carries no Joi details, so no client value is logged. */
const sshPortSchema = Joi.any()
  .custom((value, helpers) => (CredentialProtocolAdapter.isSshPort(value) ? value : helpers.error('any.invalid')))
  .error(new Error(CredentialProtocolAdapter.INVALID_SSH_PORT));

/**
 * HAP-3525: a `secret_ref` credential holds only username, port and the reference (no stored secret beside it). The check
 * reads the sibling credentials object and the body's protocol; the bare fixed Error carries no client value.
 */
const secretRefSchema = Joi.any()
  .custom((value, helpers) => {
    const [credentials, body] = helpers.state.ancestors as [Record<string, unknown>, { protocol?: unknown }];
    return parseSecretRefCredentials(body?.protocol, credentials).ok ? (value as unknown) : helpers.error('any.invalid');
  })
  .error(new Error(INVALID_SECRET_REF));

/**
 * Create Credential schema
 */
const createCredentialSchema = Joi.object({
  name: Joi.string().required().min(1).max(255),
  description: descriptionSchema,
  protocol: authProtocolSchema.required(),
  scope: credentialScopeSchema.required(),
  credentials: Joi.object().required().when('protocol', { is: Joi.valid('ssh_password', 'ssh_key'), then: Joi.object({ port: sshPortSchema, secret_ref: secretRefSchema }).unknown(true) }),
  affinity: credentialAffinitySchema.optional(),
  tags: Joi.array().items(Joi.string()).optional(),
});

/**
 * Update Credential schema
 */
const updateCredentialSchema = Joi.object({
  name: Joi.string().optional().min(1).max(255),
  description: descriptionSchema,
  // The body carries no protocol, so the SSH port rule is applied in the CRUD service against the locked stored protocol.
  // HAP-1227: a non-object payload, or one holding the read placeholder anywhere, is refused before any write.
  // HAP-1279 F-1: the old UI's junk-key shape ({0:'*', 1:'*', ..., field: value}) and any star-only value are refused the same way.
  // The bare fixed Error carries no Joi details, so no client value is echoed or logged.
  credentials: Joi.object()
    .custom((value, helpers) => (JSON.stringify(value).includes(REDACTED_PLACEHOLDER) || isRedactionArtefact(value) ? helpers.error('any.invalid') : value))
    .error(new Error(INVALID_CREDENTIALS_UPDATE))
    .optional(),
  affinity: credentialAffinitySchema.optional(),
  tags: Joi.array().items(Joi.string()).optional(),
});

/**
 * Credential Match Context schema
 */
const credentialMatchContextSchema = Joi.object({
  // `validate()` runs Joi with abortEarly:false, so `.ip()` and the pattern below also run on a value over the
  // max: the length check does not run first. The cost is bounded instead, because both are anchored or
  // single-pass regexes without nested quantifiers (linear in the input), and the body size limit caps the input.
  // Leading-zero octets (`010.000.000.001`) pass Joi's parser but are refused here, as `ipToInt` refuses them,
  // so the route never admits an address that matches no network.
  ip: Joi.string()
    .max(MAX_IPV4_LENGTH)
    .ip({ version: ['ipv4'], cidr: 'forbidden' })
    .pattern(/(?:^|\.)0\d/, { name: 'no leading-zero octet', invert: true })
    .optional(),
  hostname: Joi.string().max(MAX_HOSTNAME_LENGTH).optional(),
  os_type: Joi.string().optional(),
  device_type: Joi.string().optional(),
  environment: Joi.string().optional(),
  cloud_provider: Joi.string().optional(),
  required_protocol: authProtocolSchema.optional(),
  required_scope: credentialScopeSchema.optional(),
});

/**
 * List Credentials Query schema
 */
const listCredentialsQuerySchema = Joi.object({
  protocol: authProtocolSchema.optional(),
  scope: credentialScopeSchema.optional(),
  category: Joi.string().valid('discovery', 'connector').optional(),
  // HAP-4187: matched against name and description. PostgreSQL text holds no NUL, so one is a 400, not a failed query.
  search: Joi.string().trim().max(255).allow('').pattern(/\0/, { invert: true }).optional(),
  tags: Joi.string().optional(),
  created_by: Joi.string().optional(),
  limit: Joi.number().integer().min(1).max(1000).default(100),
  offset: Joi.number().integer().min(0).default(0),
});

/**
 * Create Credential Set schema
 */
const createCredentialSetSchema = Joi.object({
  name: Joi.string().required().min(1).max(255),
  description: descriptionSchema,
  credential_ids: Joi.array().items(Joi.string().uuid()).min(1).required(),
  strategy: Joi.string().valid('sequential', 'parallel', 'adaptive').optional().default('sequential'),
  stop_on_success: Joi.boolean().optional().default(true),
  tags: Joi.array().items(Joi.string()).optional(),
});

/**
 * Update Credential Set schema
 */
const updateCredentialSetSchema = Joi.object({
  name: Joi.string().optional().min(1).max(255),
  description: descriptionSchema,
  credential_ids: Joi.array().items(Joi.string().uuid()).min(1).optional(),
  strategy: Joi.string().valid('sequential', 'parallel', 'adaptive').optional(),
  stop_on_success: Joi.boolean().optional(),
  tags: Joi.array().items(Joi.string()).optional(),
});

/**
 * Select Credentials schema
 */
const selectCredentialsSchema = Joi.object({
  context: credentialMatchContextSchema.optional(),
  strategy: Joi.string().valid('sequential', 'parallel', 'adaptive').optional(),
});

// =============================================================================
// UNIFIED CREDENTIAL ROUTES
// =============================================================================

/**
 * POST /api/v1/credentials/match - Find best matching credential
 * Must be before /:id routes to avoid route conflicts
 */
unifiedCredentialRoutes.post(
  '/credentials/match',
  authMiddleware.requirePermission('write'),
  validateRequest(credentialMatchContextSchema, 'body'),
  credentialController.match.bind(credentialController)
);

/**
 * POST /api/v1/credentials/rank - Rank all credentials by match
 */
unifiedCredentialRoutes.post(
  '/credentials/rank',
  authMiddleware.requirePermission('write'),
  validateRequest(credentialMatchContextSchema, 'body'),
  credentialController.rank.bind(credentialController)
);

/**
 * GET /api/v1/credentials - List credentials (summaries only)
 */
unifiedCredentialRoutes.get(
  '/credentials',
  validateOptional(listCredentialsQuerySchema, 'query'),
  credentialController.list.bind(credentialController)
);

/**
 * POST /api/v1/credentials - Create credential
 */
unifiedCredentialRoutes.post(
  '/credentials',
  authMiddleware.requirePermission('write'),
  validateRequest(createCredentialSchema, 'body'),
  credentialController.create.bind(credentialController)
);

/**
 * GET /api/v1/credentials/:id - Get credential by ID
 */
unifiedCredentialRoutes.get(
  '/credentials/:id',
  credentialController.getById.bind(credentialController)
);

/**
 * PUT /api/v1/credentials/:id - Update credential
 */
unifiedCredentialRoutes.put(
  '/credentials/:id',
  authMiddleware.requirePermission('write'),
  validateRequest(updateCredentialSchema, 'body'),
  credentialController.update.bind(credentialController)
);

/**
 * DELETE /api/v1/credentials/:id - Delete credential
 */
unifiedCredentialRoutes.delete(
  '/credentials/:id',
  authMiddleware.requirePermission('write'),
  credentialController.delete.bind(credentialController)
);

/**
 * POST /api/v1/credentials/:id/validate - Validate credential
 */
unifiedCredentialRoutes.post(
  '/credentials/:id/validate',
  authMiddleware.requirePermission('write'),
  credentialController.validate.bind(credentialController)
);

// =============================================================================
// CREDENTIAL SET ROUTES
// =============================================================================

/**
 * GET /api/v1/credential-sets - List all credential sets
 */
unifiedCredentialRoutes.get(
  '/credential-sets',
  credentialSetController.list.bind(credentialSetController)
);

/**
 * POST /api/v1/credential-sets - Create credential set
 */
unifiedCredentialRoutes.post(
  '/credential-sets',
  authMiddleware.requirePermission('write'),
  validateRequest(createCredentialSetSchema, 'body'),
  credentialSetController.create.bind(credentialSetController)
);

/**
 * GET /api/v1/credential-sets/:id - Get credential set by ID
 */
unifiedCredentialRoutes.get(
  '/credential-sets/:id',
  credentialSetController.getById.bind(credentialSetController)
);

/**
 * PUT /api/v1/credential-sets/:id - Update credential set
 */
unifiedCredentialRoutes.put(
  '/credential-sets/:id',
  authMiddleware.requirePermission('write'),
  validateRequest(updateCredentialSetSchema, 'body'),
  credentialSetController.update.bind(credentialSetController)
);

/**
 * DELETE /api/v1/credential-sets/:id - Delete credential set
 */
unifiedCredentialRoutes.delete(
  '/credential-sets/:id',
  authMiddleware.requirePermission('write'),
  credentialSetController.delete.bind(credentialSetController)
);

/**
 * POST /api/v1/credential-sets/:id/select - Select credentials with strategy
 */
unifiedCredentialRoutes.post(
  '/credential-sets/:id/select',
  authMiddleware.requirePermission('write'),
  validateRequest(selectCredentialsSchema, 'body'),
  credentialSetController.select.bind(credentialSetController)
);
