// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-4349: PUT /api/v1/discovery/switch turns discovery on or off for the caller's own organization. Platform
 * administrators only, with a JWT session; server.ts authenticates before this router.
 */

import { logger } from '@cmdb/common';
import { Router } from 'express';
import type { Request, Response } from 'express';

import { getAuthMiddleware } from '../../auth/auth-bootstrap';
import { requestActor } from '../../journal-http';
import { requestOrganizationId } from '../../middleware/auth.middleware';
import { setOrganizationDiscovery } from '../../services/discovery-admission.service';

export const discoverySwitchRoutes = Router();
const authMiddleware = getAuthMiddleware();
const switchGate = [authMiddleware.requirePlatformAdmin(), authMiddleware.requireOrganization()];

/** Answers every error itself, so its promise never rejects. */
async function changeSwitch(req: Request, res: Response): Promise<void> {
  // Exactly { "enabled": boolean }: nothing is coerced and no extra key is dropped.
  const body: unknown = req.body;
  const enabled = (body as { enabled?: unknown } | null | undefined)?.enabled;
  if (typeof enabled !== 'boolean' || Object.keys(body as object).length !== 1) {
    res.status(400).json({ success: false, error: 'Bad Request', message: 'Body must be exactly {"enabled": boolean}' });
    return;
  }
  try {
    const refusal = await setOrganizationDiscovery(enabled, {
      actor: requestActor(req), organizationId: requestOrganizationId(req), ip: req.ip, userAgent: req.get('user-agent'),
    });
    if (refusal !== null) {
      res.status(refusal.status).json(refusal.body);
      return;
    }
    res.json({ success: true, data: { enabled } });
  } catch {
    logger.error('Error changing the discovery switch');
    res.status(500).json({ success: false, error: 'Internal Server Error', message: 'Internal error' });
  }
}

discoverySwitchRoutes.put('/', ...switchGate, (req, res) => void changeSwitch(req, res));
