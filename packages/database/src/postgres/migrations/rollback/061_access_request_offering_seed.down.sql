-- Rollback for 061_access_request_offering_seed.sql. MANUAL ONLY; not authorized for any environment without a
-- separate named instruction. Deletes the one seeded offering by id and internal organization, then the 061 journal
-- row. It deletes no service. Consumers that stored the offering id then read 404 for it.
-- Run: psql -v ON_ERROR_STOP=1 -f 061_access_request_offering_seed.down.sql
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
DO $rollback$
BEGIN
  IF to_regclass('public.service_offerings') IS NOT NULL THEN
    DELETE FROM service_offerings
    WHERE offering_id = 'so-975e216f-e1c6-4c78-ae07-5a126dfa569e'
      AND organization_id = '00000000-0000-0000-0000-000000000000';
  END IF;
END
$rollback$;
DELETE FROM cmdb.schema_migrations WHERE migration_name = '061_access_request_offering_seed.sql';
COMMIT;
