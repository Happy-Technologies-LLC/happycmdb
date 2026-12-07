-- Rollback for 058_internal_it_planned_services_seed.sql. MANUAL ONLY; not authorized for any environment without a
-- separate named instruction. Deletes the two seeded offerings by id, then the two seeded internal-organization
-- services only while they still carry the seed marker. A service that gained other offerings makes the service
-- delete fail on the ON DELETE RESTRICT foreign key (046): the transaction aborts and nothing is removed (fail
-- closed; retire or remove the extra offerings first). Consumers that stored either id then read 404 for it.
-- Run: psql -v ON_ERROR_STOP=1 -f 058_internal_it_planned_services_seed.down.sql
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
DO $rollback$
BEGIN
  IF to_regclass('public.service_offerings') IS NOT NULL THEN
    DELETE FROM service_offerings
    WHERE offering_id IN ('so-b79e185a-aaf0-4cce-a64b-785af395de5f', 'so-e653ad00-b69e-4c5e-bdc4-327d6e9c4c21')
      AND organization_id = '00000000-0000-0000-0000-000000000000';
  END IF;
  IF to_regclass('public.dim_business_services') IS NOT NULL THEN
    DELETE FROM dim_business_services
    WHERE service_id IN ('bs-a68f121b-8a18-45c9-8c67-634a3526efa2', 'bs-d95bb0a3-e3a2-4107-b121-56b335d9439e')
      AND organization_id = '00000000-0000-0000-0000-000000000000'
      AND metadata @> '{"seeded_by": "058_internal_it_planned_services_seed"}'::jsonb;
  END IF;
END
$rollback$;
DELETE FROM cmdb.schema_migrations WHERE migration_name = '058_internal_it_planned_services_seed.sql';
COMMIT;
