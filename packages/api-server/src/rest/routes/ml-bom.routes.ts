// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { Router, text } from 'express';

import { getAuthMiddleware } from '../../auth/auth-bootstrap';
import { auditMiddleware } from '../../middleware/audit.middleware';
import { orgReadGate } from '../../middleware/org-read-gate';
import { CI_LIST_UNAVAILABLE_RESPONSE } from '../../read-admission';
import { MlBomController } from '../controllers/ml-bom.controller';

const ML_BOM_IMPORT_MAX_BYTES = 1_048_576;

export const mlBomRoutes = Router();
const controller = new MlBomController();

// Same audience and tenant rule as GET /api/v1/cis: the organization comes only from the token.
mlBomRoutes.use(getAuthMiddleware().requireOrganization());
mlBomRoutes.use(auditMiddleware);

mlBomRoutes.get('/', orgReadGate(503, CI_LIST_UNAVAILABLE_RESPONSE, (req, res) => controller.exportMlBom(req, res)));

// HAP-3637: import, with the permission of POST /api/v1/cis. The body is read only after both checks pass (413 over 1 MiB).
mlBomRoutes.post(
  '/',
  getAuthMiddleware().requirePermission('write'),
  text({ type: 'application/vnd.cyclonedx+json', limit: ML_BOM_IMPORT_MAX_BYTES }),
  (req, res) => {
    void controller.importMlBom(req, res);
  }
);
