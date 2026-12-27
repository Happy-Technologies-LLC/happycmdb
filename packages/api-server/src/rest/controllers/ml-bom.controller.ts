// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { logger } from '@cmdb/common';
import { getNeo4jClient } from '@cmdb/database';
import type { Request, Response } from 'express';
import { int } from 'neo4j-driver';

import { requestOrganizationId } from '../../middleware/auth.middleware';
import { CIListUnavailableError, CI_LIST_UNAVAILABLE_RESPONSE, readCIList } from '../../read-admission';
import { buildMlBom, ML_BOM_CI_TYPES, ML_BOM_MEDIA_TYPE } from '../../services/ml-bom-export';

/** A larger inventory is refused: a BOM is complete or not sent at all. */
const MAX_COMPONENTS = 10_000;

export class MlBomController {
  private neo4jClient = getNeo4jClient();

  async exportMlBom(req: Request, res: Response): Promise<void> {
    try {
      const organizationId = requestOrganizationId(req);
      const cis = await readCIList(organizationId, async (pending, timeout) => {
        const session = this.neo4jClient.getSession();
        try {
          const result = await session.run(
            `MATCH (ci:CI) WHERE ci.organization_id = $organizationId AND ci.type IN $types
             RETURN ci ORDER BY ci.type, ci.id LIMIT $limit`,
            { organizationId, types: [...ML_BOM_CI_TYPES], limit: int(MAX_COMPONENTS + 1) },
            { timeout });
          const rows = result.records.map(row => (row.get('ci') as { properties: Record<string, unknown> }).properties);
          // Unlike a CI list, which leaves unsettled CIs out, one of them refuses the whole export.
          const unsettled = new Set<unknown>(pending);
          if (rows.some(ci => unsettled.has(ci['id']))) {
            throw new CIListUnavailableError();
          }
          return rows;
        } finally {
          await session.close();
        }
      });
      if (cis.length > MAX_COMPONENTS) {
        res.status(422).json({
          success: false,
          error: 'Unprocessable Entity',
          message: `The organization has more than ${MAX_COMPONENTS} AI models and datasets; a partial ML-BOM is not exported`,
        });
        return;
      }
      res.status(200).setHeader('Content-Type', ML_BOM_MEDIA_TYPE);
      // A Buffer keeps Express from adding a charset to the media type.
      res.send(Buffer.from(JSON.stringify(buildMlBom(cis))));
    } catch (error) {
      if (error instanceof CIListUnavailableError) {
        res.status(503).json(CI_LIST_UNAVAILABLE_RESPONSE);
        return;
      }
      logger.error('Error exporting ML-BOM', error);
      res.status(500).json({ success: false, error: 'Failed to export ML-BOM', message: 'Internal error' });
    }
  }
}
