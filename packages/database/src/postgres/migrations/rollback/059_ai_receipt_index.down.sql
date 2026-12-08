-- Rollback for 059_ai_receipt_index.sql. MANUAL ONLY; not authorized for any environment without a separate
-- named instruction. Not run by the migrator (it reads only *.sql directly inside migrations/).
--
-- When: AFTER replacing the API image with one older than HAP-1448. An older image never names the table.
-- The index is a projection of HIVE's C6 receipts: dropping it loses nothing C6 still holds, and re-applying 059 plus the
-- next sync (or rebuild-ai-receipt-index.ts) repopulates it. Also un-records the migration so re-applying 059 recreates it.
-- The c6_receipts row of ai_sync_cursors is left as it is (047's table, not this one's): after a re-apply, delete it (or run
-- the rebuild) so the next sync does not resume from a watermark the empty table no longer backs.
--
-- Run: psql -v ON_ERROR_STOP=1 -f 059_ai_receipt_index.down.sql
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
DROP TABLE IF EXISTS public.ai_receipt_index;
DELETE FROM cmdb.schema_migrations WHERE migration_name = '059_ai_receipt_index.sql';
COMMIT;
