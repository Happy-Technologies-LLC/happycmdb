-- Rollback for 065_audit_log_change_timeline_index.sql. MANUAL ONLY; not authorized for any environment without a
-- separate named instruction. Not run by the migrator (it reads only *.sql directly inside migrations/).
--
-- Dropping the index loses no data: the change timeline reads the same rows, sequentially. Also un-records the
-- migration so re-applying 065 recreates it.
--
-- Run: psql -v ON_ERROR_STOP=1 -f 065_audit_log_change_timeline_index.down.sql
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
DROP INDEX IF EXISTS public.idx_audit_log_ci_org_timestamp;
DELETE FROM cmdb.schema_migrations WHERE migration_name = '065_audit_log_change_timeline_index.sql';
COMMIT;
