/**
 * HAP-1448 (AAI S5): one organization's run of the receipt index sync, with the organization's own C6 token. It imports no
 * database code at all (not by relative path, not the `@cmdb/database` barrel, not even a type): the caller builds the
 * stores and passes them in. The worker (compiled) builds them from the barrel; the rebuild CLI (never compiled) builds
 * them by relative path on its transaction client. A relative `../../../database/src` import here would compile to a
 * `require` that has no `.js` in `dist`.
 *
 * A walk is one pass over C6's listing from `since` to its end. The C6 page cursor is saved across runs
 * (`AISyncCursors.saveWalk`, in the `cursor` column behind a `walk:` prefix) when a run stops before the end of the
 * listing: at C6_MAX_PAGES pages, or after C6_OVERLAP_MAX_PAGES pages that held nothing newer than the watermark
 * (`c6_page_limit` and `c6_overlap_capped`, soft progress codes: success true). The next run resumes from the saved cursor;
 * no receipt is skipped. A saved cursor C6 has expired (404 on the first request of a resumed run, Suite Contracts v2 F5 (a))
 * restarts the same walk from its start with the same `since`.
 *
 * The watermark is `ai_sync_cursors.as_of`, the latest `signed_at` the index holds; it moves only when a walk reaches the
 * end of the listing (and ends the saved walk). The next walk asks C6 for `since = watermark - C6_OVERLAP_MS`, because
 * `signed_at` order is not verified to match append order. Rows are insert-if-absent on (organization_id, receipt_id), so
 * the overlap re-reads receipts already held and stores nothing twice. A run that fails keeps the rows it inserted, the
 * saved walk and the watermark.
 */
import { C6Client, C6Error, type C6ErrorCode, type C6Receipt, type C6ReceiptPage } from './c6-client';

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
  read(organizationId: string, stream: 'c6_receipts'): Promise<{ asOf: Date | null; walkCursor: string | null } | null>;
  advance(organizationId: string, stream: 'c6_receipts', cursor: string, asOf: Date): Promise<void>;
  saveWalk(organizationId: string, stream: 'c6_receipts', pageCursor: string, softCode: C6ProgressCode): Promise<void>;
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
/** A bound on one run's overlap pages: pages with nothing newer than the watermark, which only re-read held receipts. */
export const C6_OVERLAP_MAX_PAGES = 50;

/** A run that stopped at a bound with the walk saved: success, not an error. */
export type C6ProgressCode = 'c6_page_limit' | 'c6_overlap_capped';

export interface C6SyncResult {
  success: boolean;
  inserted: number;
  seen: number;
  code?: C6ErrorCode | C6ProgressCode;
}

const toRow = (r: C6Receipt): C6ReceiptRow => ({
  receiptId: r.receipt_id, requestId: r.request_id, serviceId: r.service_id, releaseDigest: r.release_digest, runId: r.run_id,
  outcomeStatus: r.outcome_status, signedBy: r.signed_by, signedAt: new Date(r.signed_at),
});

/**
 * Syncs one organization. The organization id is the argument's, never a C6 item's (`tenant_id` is not read). The result
 * is counts, plus the fixed `code`: the failure's, or the progress code of a run that stopped at a bound (no token, URL or body).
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
  const stored = await cursors.read(organizationId, STREAM);
  const watermark = stored?.asOf ?? null;
  const since = watermark !== null ? new Date(watermark.getTime() - C6_OVERLAP_MS).toISOString() : undefined;
  const savedCursor = stored?.walkCursor ?? undefined;
  let cursor = savedCursor;
  const request = (): Promise<C6ReceiptPage> =>
    client.listReceipts({ ...(since === undefined ? {} : { since }), ...(cursor === undefined ? {} : { cursor }) });
  const stop = async (pageCursor: string, code: C6ProgressCode): Promise<C6SyncResult> => {
    await cursors.saveWalk(organizationId, STREAM, pageCursor, code);
    return { ...result, success: true, code };
  };
  let overlapPages = 0;
  try {
    for (let page = 1; ; page++) {
      let listed: C6ReceiptPage;
      try {
        listed = await request();
      } catch (error) {
        // The first request of a resumed run: C6 expired the saved cursor. Restart the same walk, same `since`, no cursor.
        if (!(page === 1 && savedCursor !== undefined && error instanceof C6Error && error.code === 'c6_not_found')) {
          throw error;
        }
        cursor = undefined;
        listed = await request();
      }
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
      if (watermark !== null && listed.items.every(item => new Date(item.signed_at).getTime() <= watermark.getTime())) {
        overlapPages++;
      }
      if (overlapPages >= C6_OVERLAP_MAX_PAGES) {
        return await stop(listed.nextCursor, 'c6_overlap_capped');
      }
      if (page >= C6_MAX_PAGES) {
        return await stop(listed.nextCursor, 'c6_page_limit');
      }
      cursor = listed.nextCursor;
    }
  } catch (error) {
    if (!(error instanceof C6Error)) {
      throw error;
    }
    return fail(error.code);
  }
}
