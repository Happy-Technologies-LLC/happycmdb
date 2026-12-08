/**
 * HAP-1448 (AAI S5): one organization's run of the receipt index sync, with the organization's own C6 token. It imports no
 * database code at all (not by relative path, not the `@cmdb/database` barrel, not even a type): the caller builds the
 * stores and passes them in. The worker (compiled) builds them from the barrel; the rebuild CLI (never compiled) builds
 * them by relative path on its transaction client. A relative `../../../database/src` import here would compile to a
 * `require` that has no `.js` in `dist`.
 *
 * The C6 cursor is used only within one run and is never stored. What is stored is a watermark: `ai_sync_cursors.as_of`
 * holds the latest `signed_at` the index holds, and the next run asks C6 for `since = watermark - C6_OVERLAP_MS`, because
 * `signed_at` order is not verified to match append order. Rows are insert-if-absent on (organization_id, receipt_id), so
 * the overlap re-reads receipts already held and stores nothing twice. The watermark advances only after the last page; a
 * run that fails (or reaches the page bound) keeps the rows it inserted and leaves the watermark alone.
 */
import { C6Client, C6Error, type C6ErrorCode, type C6Receipt } from './c6-client';

const STREAM = 'c6_receipts';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The receipt row the store takes (structurally `AIReceiptRow`). */
export interface C6ReceiptRow {
  receiptId: string;
  requestId: string;
  serviceId: string;
  releaseDigest: string;
  runId: string;
  outcomeStatus: string;
  signedBy: string;
  signedAt: Date;
}

/** What the run needs of the receipt index; `AIReceiptIndex` satisfies it. */
export interface C6ReceiptStore {
  insertIfAbsent(organizationId: string, receipts: readonly C6ReceiptRow[], projectionAsOf: Date): Promise<number>;
  maxSignedAt(organizationId: string): Promise<Date | null>;
}

/** What the run needs of the sync cursors; `AISyncCursors` satisfies it. */
export interface C6CursorStore {
  read(organizationId: string, stream: 'c6_receipts'): Promise<{ asOf: Date | null } | null>;
  advance(organizationId: string, stream: 'c6_receipts', cursor: string, asOf: Date): Promise<void>;
  recordError(organizationId: string, stream: 'c6_receipts', code: string): Promise<void>;
  recordSuccess(organizationId: string, stream: 'c6_receipts'): Promise<void>;
}

export interface C6SyncStores {
  receipts: C6ReceiptStore;
  cursors: C6CursorStore;
}

/** How far before the watermark a run asks C6 to start (a named constant, never configuration). */
export const C6_OVERLAP_MS = 24 * 60 * 60 * 1000;
/** A bound on one run's pages (100 receipts each), so a looping cursor cannot run a sync forever. */
export const C6_MAX_PAGES = 200;

export interface C6SyncResult {
  success: boolean;
  inserted: number;
  seen: number;
  code?: C6ErrorCode;
}

const toRow = (r: C6Receipt): C6ReceiptRow => ({
  receiptId: r.receipt_id, requestId: r.request_id, serviceId: r.service_id, releaseDigest: r.release_digest, runId: r.run_id,
  outcomeStatus: r.outcome_status, signedBy: r.signed_by, signedAt: new Date(r.signed_at),
});

/**
 * Syncs one organization. The organization id is the argument's, never a C6 item's (`tenant_id` is not read). The result
 * is counts, plus the fixed `code` on failure: no token, URL or body.
 */
export async function runC6ReceiptSync(stores: C6SyncStores, organizationId: string, token: string, baseUrl: string): Promise<C6SyncResult> {
  if (!UUID.test(organizationId)) {
    throw new Error('runC6ReceiptSync: invalid organization id');
  }
  const { cursors, receipts: index } = stores;
  const client = new C6Client(baseUrl, token);
  const result: C6SyncResult = { success: false, inserted: 0, seen: 0 };
  const fail = async (code: C6ErrorCode): Promise<C6SyncResult> => {
    await cursors.recordError(organizationId, STREAM, code);
    return { ...result, code };
  };
  const watermark = (await cursors.read(organizationId, STREAM))?.asOf;
  const since = watermark !== undefined && watermark !== null ? new Date(watermark.getTime() - C6_OVERLAP_MS).toISOString() : undefined;
  let cursor: string | undefined;
  try {
    for (let page = 0; page < C6_MAX_PAGES; page++) {
      const listed = await client.listReceipts({ ...(since === undefined ? {} : { since }), ...(cursor === undefined ? {} : { cursor }) });
      result.seen += listed.items.length;
      result.inserted += await index.insertIfAbsent(organizationId, listed.items.map(toRow), new Date(listed.asOf));
      if (listed.nextCursor === null) {
        const latest = await index.maxSignedAt(organizationId);
        if (latest === null) {
          await cursors.recordSuccess(organizationId, STREAM);
        } else {
          await cursors.advance(organizationId, STREAM, latest.toISOString(), latest);
        }
        return { ...result, success: true };
      }
      cursor = listed.nextCursor;
    }
  } catch (error) {
    if (!(error instanceof C6Error)) {
      throw error;
    }
    return fail(error.code);
  }
  return fail('c6_page_limit');
}
