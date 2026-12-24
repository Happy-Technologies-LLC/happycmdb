-- Rollback for 060_credential_vault_bindings.sql. MANUAL ONLY; not authorized for any environment without a separate
-- named instruction. Not run by the migrator (it reads only *.sql directly inside migrations/).
--
-- When: AFTER replacing the API image with one older than HAP-3525. An older image never names either table.
-- DATA LOSS: this drops every organization's Vault binding (address, role_id, the encrypted AppRole secret_id) and the
-- whole secret_ref audit trail. Export credential_secret_ref_events first if the trail must be kept. `secret_ref`
-- credentials in the credentials table stay as they are (an older image treats the reference object as an opaque stored
-- value and never resolves it). Also un-records the migration so re-applying 060 recreates both tables, and 063 (DELETE on the
-- bindings) so its grant returns with them.
--
-- Run: psql -v ON_ERROR_STOP=1 -f 060_credential_vault_bindings.down.sql
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
DROP TABLE IF EXISTS public.credential_secret_ref_events;
DROP TABLE IF EXISTS public.credential_vault_bindings;
DELETE FROM cmdb.schema_migrations
  WHERE migration_name IN ('060_credential_vault_bindings.sql', '063_credential_vault_binding_delete.sql');
COMMIT;
