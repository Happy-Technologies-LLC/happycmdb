// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3609: /api/v1/vault-binding. server.ts authenticates all /api/v1 requests before this router. Only an
 * organization admin's JWT session passes; API keys are refused. No auditMiddleware (a no-op): the controller logs
 * each change.
 */

import { Router } from 'express';

import { getAuthMiddleware } from '../../auth/auth-bootstrap';
import { VaultBindingController } from '../controllers/vault-binding.controller';

export const vaultBindingRoutes = Router();
const controller = new VaultBindingController();
const authMiddleware = getAuthMiddleware();

vaultBindingRoutes.use(
  authMiddleware.requireJwtSession(),
  authMiddleware.requirePermission('admin'),
  authMiddleware.requireOrganization()
);
// The handlers answer every error themselves, so their promises never reject.
vaultBindingRoutes.put('/', (req, res) => void controller.put(req, res));
vaultBindingRoutes.get('/', (req, res) => void controller.get(req, res));
vaultBindingRoutes.delete('/', (req, res) => void controller.delete(req, res));
