// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Discovery Definition Routes
 *
 * REST API routes for managing discovery definitions - reusable discovery configurations.
 *
 * Authentication is enforced centrally: server.ts mounts
 * `authMiddleware.authenticate()` on every /api/v1 route before this
 * router. Create/update/delete mutate definition state, so they additionally
 * require the 'write' permission (`authMiddleware.requirePermission('write')`,
 * satisfied by operator, agent, and admin roles). Run, schedule enable and
 * schedule disable require a platform administrator's JWT session instead
 * (HAP-4349); 'write' grants none of the three. Normal listing and reads require
 * authentication; the quarantined-row inventory additionally requires admin.
 * Every route is scoped to the caller's organization claim.
 */

import { Router } from 'express';
import Joi from 'joi';
import { DiscoveryDefinitionController } from '../controllers/discovery-definition.controller';
import { validateRequest, validateOptional } from '../middleware/validation.middleware';
import { schemas, strictDiscoveryDefinitionConfig } from '@cmdb/common';
import { getAuthMiddleware } from '../../auth/auth-bootstrap';
import { optionalRequestOrganizationId } from '../../middleware/auth.middleware';
import { sendForbidden } from '../../middleware/forbidden-response';
import type { Request, Response, NextFunction } from 'express';

function requireDefinitionOrganization(req: Request, res: Response, next: NextFunction): void {
  if (!optionalRequestOrganizationId(req)) {
    sendForbidden(res, 'ORGANIZATION_REQUIRED', 'Organization claim required');
    return;
  }
  next();
}

export const discoveryDefinitionRoutes = Router();
const controller = new DiscoveryDefinitionController();
const authMiddleware = getAuthMiddleware();
// Declared ahead of the router-wide organization check, so that a caller who is no platform administrator is told
// that first. Run and schedule enable answer 503 until the journaled cutover even when every check passes.
const executionGate = [authMiddleware.requirePlatformAdmin(), requireDefinitionOrganization];

// The three handlers answer every error themselves, so their promises never reject.
// POST /api/v1/discovery/definitions/:id/run
discoveryDefinitionRoutes.post('/:id/run', ...executionGate, (req, res) => void controller.runDefinition(req, res));

// POST /api/v1/discovery/definitions/:id/schedule/enable
discoveryDefinitionRoutes.post('/:id/schedule/enable', ...executionGate,
  (req, res) => void controller.enableSchedule(req, res));

// POST /api/v1/discovery/definitions/:id/schedule/disable - the stop: no switch, revision or audit-chain refusal
discoveryDefinitionRoutes.post('/:id/schedule/disable', ...executionGate,
  (req, res) => void controller.disableSchedule(req, res));

discoveryDefinitionRoutes.use(requireDefinitionOrganization);

// Do not let validation details reflect arbitrary inline credential values.
function rejectUnsafeDefinitionConfig(req: Request, res: Response, next: NextFunction): void {
  if (req.body?.config !== undefined) {
    try {
      strictDiscoveryDefinitionConfig(req.body.config);
    } catch {
      res.status(400).json({ success: false, error: 'Bad Request', message: 'Invalid discovery scan configuration' });
      return;
    }
  }
  next();
}

// Joi's object clone drops an own `__proto__` key without an error, so refuse it before validation.
function rejectPrototypeFieldMapping(req: Request, res: Response, next: NextFunction): void {
  const mappings = (req.body as { field_mappings?: unknown } | undefined)?.field_mappings;
  if (typeof mappings === 'object' && mappings !== null && Object.keys(mappings).includes('__proto__')) {
    res.status(400).json({ success: false, error: 'Bad Request', message: 'Invalid field mappings' });
    return;
  }
  next();
}

const scanOptionsSchema = Joi.object({
  aggressive: Joi.boolean(), osDetection: Joi.boolean(), serviceDetection: Joi.boolean(),
  fullPortScan: Joi.boolean(), portScan: Joi.boolean(),
});
const configSchema = Joi.object({
  targets: Joi.array().items(Joi.string()), range: Joi.string(), scanOptions: scanOptionsSchema,
});

// HAP-4186: an over-bound or empty key or value is a 400; `validate` strips unknown keys unless told not to.
const fieldMappingsSchema = Joi.object()
  .pattern(Joi.string().max(255), Joi.string().max(255))
  .max(100)
  .prefs({ stripUnknown: false });

// Validation schemas
const createDefinitionSchema = Joi.object({
  name: Joi.string().required().min(1).max(255),
  description: Joi.string().optional().max(1000),
  provider: schemas.discoveryProvider.required(),
  method: schemas.discoveryMethod.required(),
  credential_id: Joi.string().uuid().when('provider', {
    is: 'ssh',
    then: Joi.required(),
    otherwise: Joi.optional()
  }),
  agent_id: Joi.string().max(255).when('method', {
    is: 'agent',
    then: Joi.required(),
    otherwise: Joi.optional()
  }),
  config: configSchema.optional().default({}),
  schedule: Joi.string().optional(), // Cron expression
  field_mappings: fieldMappingsSchema.optional(),
  is_active: Joi.boolean().optional().default(true),
  tags: Joi.array().items(Joi.string()).optional(),
});

const updateDefinitionSchema = Joi.object({
  name: Joi.string().optional().min(1).max(255),
  description: Joi.string().allow('').optional().max(1000),
  provider: schemas.discoveryProvider.optional(),
  method: schemas.discoveryMethod.optional(),
  credential_id: Joi.string().uuid().optional(),
  agent_id: Joi.string().max(255).optional(),
  config: configSchema.optional(),
  schedule: Joi.string().allow(null).optional(), // null clears the stored expression
  field_mappings: fieldMappingsSchema.optional(),
  is_active: Joi.boolean().optional(),
  tags: Joi.array().items(Joi.string()).optional(),
});

const listDefinitionsQuerySchema = Joi.object({
  provider: schemas.discoveryProvider.optional(),
  is_active: Joi.string().valid('true', 'false').optional(),
  created_by: Joi.string().optional(),
});

// POST /api/v1/discovery/definitions - Create new definition (write)
discoveryDefinitionRoutes.post(
  '/',
  authMiddleware.requirePermission('write'),
  rejectUnsafeDefinitionConfig,
  rejectPrototypeFieldMapping,
  validateRequest(createDefinitionSchema, 'body'),
  controller.createDefinition.bind(controller)
);

// GET /api/v1/discovery/definitions - List all definitions
discoveryDefinitionRoutes.get(
  '/',
  validateOptional(listDefinitionsQuerySchema, 'query'),
  controller.listDefinitions.bind(controller)
);

// GET /migration/inventory - admin-only, redacted tenant-scoped quarantine inventory.
discoveryDefinitionRoutes.get(
  '/migration/inventory',
  authMiddleware.requireRole('admin'),
  controller.listUnsafeDefinitionIds.bind(controller)
);

// GET /api/v1/discovery/definitions/:id - Get definition by ID
discoveryDefinitionRoutes.get(
  '/:id',
  controller.getDefinition.bind(controller)
);

// PUT /api/v1/discovery/definitions/:id - Update definition (write)
discoveryDefinitionRoutes.put(
  '/:id',
  authMiddleware.requirePermission('write'),
  rejectUnsafeDefinitionConfig,
  rejectPrototypeFieldMapping,
  validateRequest(updateDefinitionSchema, 'body'),
  controller.updateDefinition.bind(controller)
);

// DELETE /api/v1/discovery/definitions/:id - Delete definition (write)
discoveryDefinitionRoutes.delete(
  '/:id',
  authMiddleware.requirePermission('write'),
  controller.deleteDefinition.bind(controller)
);
