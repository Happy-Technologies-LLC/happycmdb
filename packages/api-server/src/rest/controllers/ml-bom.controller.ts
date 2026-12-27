// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { errorClassFields, logger } from '@cmdb/common';
import { AISyncSourceConflict, AISyncWriteRefused, AISyncWriter, auditChainReady, getNeo4jClient } from '@cmdb/database';
import type { Request, Response } from 'express';
import { int } from 'neo4j-driver';

import { requestActor, sendJournalError } from '../../journal-http';
import { requestOrganizationId } from '../../middleware/auth.middleware';
import { CIListUnavailableError, CI_LIST_UNAVAILABLE_RESPONSE, readCIList } from '../../read-admission';
import { buildMlBom, ML_BOM_CI_TYPES, ML_BOM_MEDIA_TYPE } from '../../services/ml-bom-export';
import { planMlBomImport, withinMlBomShape } from '../../services/ml-bom-import';
import { isCycloneDx17 } from '../../services/ml-bom-schema';

/** A larger inventory is refused: a BOM is complete or not sent at all. */
const MAX_COMPONENTS = 10_000;

const badRequest = (res: Response, code: string, message: string): void => {
  res.status(400).json({ success: false, error: 'Bad Request', code, message });
};

/** `source` is left out for a CI that states none. */
const conflictEntry = (index: number, conflict: AISyncSourceConflict): { index: number; ci_id: string; source?: string } => ({
  index, ci_id: conflict.ciId, ...(conflict.holdingSource !== null && { source: conflict.holdingSource }),
});
const SOURCE_CONFLICT = { success: false, error: 'Conflict', code: 'source_conflict', message: 'Another source holds a named CI' };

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

  /**
   * HAP-3637: every check, the writer's and the ownership one included, runs before the first write, so a refused file
   * writes nothing. A source that takes a CI after the check stops the import at that CI (409); what was written before
   * stays, and posting the file again is idempotent.
   */
  async importMlBom(req: Request, res: Response): Promise<void> {
    if (Object.keys(req.query).length > 0) {
      badRequest(res, 'unexpected_query', 'No query parameter is accepted');
      return;
    }
    if (typeof req.body !== 'string') {
      res.status(415).json({ success: false, error: 'Unsupported Media Type', code: 'cyclonedx_json_required',
        message: 'Send application/vnd.cyclonedx+json' });
      return;
    }
    let bom: unknown;
    try {
      bom = JSON.parse(req.body);
    } catch {
      badRequest(res, 'invalid_json', 'The body is not JSON');
      return;
    }
    if (!withinMlBomShape(bom)) {
      badRequest(res, 'document_too_complex',
        'An array or object has over 1000 members, arrays hold over 2000000 member pairs, or nesting is deeper than 32');
      return;
    }
    if ((bom as { specVersion?: unknown } | null)?.specVersion !== '1.7') {
      badRequest(res, 'unsupported_spec_version', 'specVersion must be "1.7"');
      return;
    }
    if (!isCycloneDx17(bom)) {
      badRequest(res, 'schema_invalid', 'The body is not a valid CycloneDX 1.7 BOM');
      return;
    }
    try {
      const organizationId = requestOrganizationId(req);
      const writer = new AISyncWriter(this.neo4jClient);
      const { writes, rejected, skipped } = planMlBomImport(bom);
      const conflicts: Array<ReturnType<typeof conflictEntry>> = [];
      for (const { index, write } of writes) {
        try {
          const { conflict } = await writer.inspect(organizationId, 'ml_bom', write);
          if (conflict !== null) {
            conflicts.push(conflictEntry(index, conflict));
          }
        } catch (error) {
          if (!(error instanceof AISyncWriteRefused)) {
            throw error;
          }
          rejected.push({ index, reason: 'refused_by_writer' });
        }
      }
      if (rejected.length > 0) {
        res.status(422).json({ success: false, error: 'Unprocessable Entity', code: 'rejected_components',
          message: 'Nothing was imported', rejected: rejected.sort((a, b) => a.index - b.index) });
        return;
      }
      if (!auditChainReady()) {
        res.status(503).json({ success: false, error: 'Service Unavailable', message: 'CI write temporarily unavailable' });
        return;
      }
      if (conflicts.length > 0) {
        res.status(409).json({ ...SOURCE_CONFLICT, conflicts });
        return;
      }
      const written: Array<{ index: number; ci_id: string; action: 'created' | 'updated' | 'unchanged' }> = [];
      let completed = false;
      try {
        for (const { index, write } of writes) {
          try {
            const { ciId, action } = await writer.upsert(organizationId, 'ml_bom', write);
            written.push({ index, ci_id: ciId, action });
          } catch (error) {
            if (!(error instanceof AISyncSourceConflict)) {
              throw error;
            }
            res.status(409).json({ ...SOURCE_CONFLICT, conflicts: [conflictEntry(index, error)],
              written: written.filter(component => component.action !== 'unchanged') });
            return;
          }
        }
        completed = true;
      } finally {
        // The audit rows name `sync:ml_bom`: this line ties the writes to the uploader, however the import ends.
        const count = (action: string): number => written.filter(component => component.action === action).length;
        logger.info(completed ? 'ML-BOM imported' : 'ML-BOM import stopped', { organization_id: organizationId,
          user_id: requestActor(req), created: count('created'), updated: count('updated'), unchanged: count('unchanged'),
          skipped: skipped.length });
      }
      const components = [...written,
        ...skipped.map(index => ({ index, action: 'skipped', reason: 'unsupported_component_type' }))];
      res.status(200).json({ success: true, components: components.sort((a, b) => a.index - b.index) });
    } catch (error) {
      if (sendJournalError(res, error)) {
        return;
      }
      logger.error('Error importing ML-BOM', errorClassFields(error));
      res.status(500).json({ success: false, error: 'Failed to import ML-BOM', message: 'Internal error' });
    }
  }
}
