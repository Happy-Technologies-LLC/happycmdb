// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1448 (AAI S5): the only SQL on ai_receipt_index (migration 059). Tenancy is application-level, as for
 * ai_sync_cursors: every statement carries the organization id, which the caller takes from the verified principal and
 * never from a C6 item. The app logins hold SELECT and INSERT only: `insertIfAbsent` never edits a stored row, and
 * `deleteAll` runs only for the migration owner's rebuild (rebuild-ai-receipt-index.ts).
 *
 * This module imports nothing, so an operator script can load it without the `@cmdb/database` barrel.
 */

/** The ten columns of the index except organization_id (the key every statement is scoped by) and projection_as_of. */
export interface AIReceiptRow {
  receiptId: string;
  requestId: string;
  serviceId: string;
  releaseDigest: string;
  runId: string;
  outcomeStatus: string;
  signedBy: string;
  signedAt: Date;
}

/** A pg Pool or client. */
export interface AIReceiptIndexDb {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

const COLUMNS = `receipt_id AS "receiptId", request_id AS "requestId", service_id AS "serviceId",
  release_digest AS "releaseDigest", run_id AS "runId", outcome_status AS "outcomeStatus", signed_by AS "signedBy",
  signed_at AS "signedAt"`;

export class AIReceiptIndex {
  constructor(private readonly db: AIReceiptIndexDb) {}

  /**
   * Inserts the receipts this organization does not hold yet, stamped with the C6 page's `projectionAsOf`, and returns how
   * many were new. A receipt already held (same organization and receipt id) is left exactly as it is.
   */
  async insertIfAbsent(organizationId: string, receipts: readonly AIReceiptRow[], projectionAsOf: Date): Promise<number> {
    if (receipts.length === 0) {
      return 0;
    }
    const params: unknown[] = [organizationId, projectionAsOf];
    const tuples = receipts.map(r => {
      const first = params.length + 1;
      params.push(r.receiptId, r.requestId, r.serviceId, r.releaseDigest, r.runId, r.outcomeStatus, r.signedBy, r.signedAt);
      return `($1, ${Array.from({ length: 8 }, (_, i) => `$${first + i}`).join(', ')}, $2)`;
    });
    const { rows } = await this.db.query(`INSERT INTO ai_receipt_index (organization_id, receipt_id, request_id, service_id,
        release_digest, run_id, outcome_status, signed_by, signed_at, projection_as_of)
      VALUES ${tuples.join(', ')}
      ON CONFLICT (organization_id, receipt_id) DO NOTHING RETURNING receipt_id`, params);
    return rows.length;
  }

  /** The latest `signed_at` this organization holds; null when it holds no receipt. */
  async maxSignedAt(organizationId: string): Promise<Date | null> {
    const { rows } = await this.db.query(
      'SELECT max(signed_at) AS "maxSignedAt" FROM ai_receipt_index WHERE organization_id = $1', [organizationId]);
    return (rows as Array<{ maxSignedAt: Date | null }>)[0]?.maxSignedAt ?? null;
  }

  /** Every row of this organization, ordered by receipt id (the rebuild's comparison and hash order). */
  async list(organizationId: string): Promise<AIReceiptRow[]> {
    const { rows } = await this.db.query(
      `SELECT ${COLUMNS} FROM ai_receipt_index WHERE organization_id = $1 ORDER BY receipt_id COLLATE "C"`, [organizationId]);
    return rows as AIReceiptRow[];
  }

  /** Removes this organization's rows. Needs DELETE, which only the migration owner holds: the rebuild's first step. */
  async deleteAll(organizationId: string): Promise<void> {
    await this.db.query('DELETE FROM ai_receipt_index WHERE organization_id = $1', [organizationId]);
  }
}
