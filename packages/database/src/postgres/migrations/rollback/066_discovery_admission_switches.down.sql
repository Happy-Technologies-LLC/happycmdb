-- Rollback for 066_discovery_admission_switches.sql. MANUAL ONLY; not authorized for any environment without a separate
-- named instruction. Not run by the migrator (it reads only *.sql directly inside migrations/).
--
-- Order: redeploy an API build without HAP-4349 first (this one reads these columns and tables). Refuses while
-- discovery_audit_outbox holds a row: each row is a stop that is not yet in the audit chain (design section h). Let an
-- API with AUDIT_CHAIN_KEY drain it, then run this again.
--
-- Loses: every organization's discovery switch, the switch history and every schedule approval. Definition rows stay.
-- Keeps: the DISCOVERY value of audit_entity_type. PostgreSQL cannot drop an enum value, and the audit_log rows written
-- with it are part of the hash chain, which must not lose rows.
--
-- Run: psql -v ON_ERROR_STOP=1 -f 066_discovery_admission_switches.down.sql
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
DO $hap4349$
BEGIN
  IF to_regclass('public.discovery_audit_outbox') IS NOT NULL THEN
    -- Held to COMMIT: no stop can be recorded between this check and the DROP.
    LOCK TABLE public.discovery_audit_outbox IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM public.discovery_audit_outbox) THEN
      RAISE EXCEPTION '066 rollback: discovery_audit_outbox holds unappended stops; drain it first';
    END IF;
  END IF;
END
$hap4349$;
DROP TABLE IF EXISTS public.discovery_audit_outbox, public.discovery_switch_history, public.discovery_tenant_switches;
ALTER TABLE IF EXISTS public.discovery_definitions
  DROP COLUMN IF EXISTS schedule_enabled,
  DROP COLUMN IF EXISTS schedule_enabled_by,
  DROP COLUMN IF EXISTS schedule_enabled_at,
  DROP COLUMN IF EXISTS approved_revision;
DELETE FROM cmdb.schema_migrations WHERE migration_name = '066_discovery_admission_switches.sql';
COMMIT;
