-- Rollback for 064_connector_connection_secrets.sql. MANUAL ONLY; not authorized for any environment without a
-- separate named instruction. Not run by the migrator (it reads only *.sql directly inside migrations/).
--
-- When: AFTER the connector rollback (reencrypt-credentials-v2 --rollback-connectors) has moved every encrypted value
-- back into `connection`, and after replacing the API and integration hub images with ones that do not use these
-- columns. Refuses, changing nothing, while any row still holds connection_secrets: dropping the column would lose them.
-- Restores the 023 budget constraint and un-records the migration so re-applying 064 adds the columns again.
--
-- Run: psql -v ON_ERROR_STOP=1 -f 064_connector_connection_secrets.down.sql
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
-- No save may add an envelope between the check and the column drop.
LOCK TABLE connector_configurations IN ACCESS EXCLUSIVE MODE;
DO $hap4188$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
      AND table_name = 'connector_configurations' AND column_name = 'connection_secrets') THEN
    IF EXISTS (SELECT 1 FROM public.connector_configurations WHERE connection_secrets IS NOT NULL) THEN
      RAISE EXCEPTION 'connector_configurations still holds encrypted connection secrets: run --rollback-connectors first';
    END IF;
  END IF;
END
$hap4188$;
ALTER TABLE connector_configurations DROP CONSTRAINT IF EXISTS connector_config_json_budget;
ALTER TABLE connector_configurations ADD CONSTRAINT connector_config_json_budget CHECK (
  octet_length(connection::text)
    + octet_length(COALESCE(options, '{}'::jsonb)::text)
    + octet_length(COALESCE(resource_configs, '{}'::jsonb)::text) <= 65536
  AND public.connector_jsonb_nodes(connection)
    + public.connector_jsonb_nodes(COALESCE(options, '{}'::jsonb))
    + public.connector_jsonb_nodes(COALESCE(resource_configs, '{}'::jsonb)) <= 4096
) NOT VALID;
ALTER TABLE connector_configurations
  DROP COLUMN IF EXISTS connection_secrets,
  DROP COLUMN IF EXISTS connection_secrets_bytes,
  DROP COLUMN IF EXISTS connection_secrets_nodes;
DELETE FROM cmdb.schema_migrations WHERE migration_name = '064_connector_connection_secrets.sql';
COMMIT;
