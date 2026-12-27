// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { Router } from 'express';

import { getAuthMiddleware } from '../../auth/auth-bootstrap';
import { auditMiddleware } from '../../middleware/audit.middleware';
import { orgReadGate } from '../../middleware/org-read-gate';
import { CI_LIST_UNAVAILABLE_RESPONSE } from '../../read-admission';
import { MlBomController } from '../controllers/ml-bom.controller';

export const mlBomRoutes = Router();
const controller = new MlBomController();

// Same audience and tenant rule as GET /api/v1/cis: the organization comes only from the token.
mlBomRoutes.use(getAuthMiddleware().requireOrganization());
mlBomRoutes.use(auditMiddleware);

mlBomRoutes.get('/', orgReadGate(503, CI_LIST_UNAVAILABLE_RESPONSE, (req, res) => controller.exportMlBom(req, res)));
