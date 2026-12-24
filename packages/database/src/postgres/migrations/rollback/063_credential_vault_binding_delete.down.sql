-- Rollback for 063_credential_vault_binding_delete.sql. MANUAL ONLY; not authorized for any environment without a
-- separate named instruction. Not run by the migrator (it reads only *.sql directly inside migrations/).
--
-- When: AFTER replacing the API image with one that has no DELETE /api/v1/vault-binding route (that route answers 500
-- without the grant). Loses no data. Revokes DELETE from the app logins and un-records the migration so re-applying 063
-- grants it again. On staging, the app-login service of a checkout that still lists DELETE grants it back to cmdb_app.
--
-- Run: psql -v ON_ERROR_STOP=1 -f 063_credential_vault_binding_delete.down.sql
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
DO $acl$
DECLARE
  app_login text;
BEGIN
  IF to_regclass('public.credential_vault_bindings') IS NULL THEN
    RETURN;
  END IF;
  FOREACH app_login IN ARRAY ARRAY['cmdb_user', 'cmdb_app'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app_login) THEN
      EXECUTE format('REVOKE DELETE ON public.credential_vault_bindings FROM %I', app_login);
    END IF;
  END LOOP;
END
$acl$;
DELETE FROM cmdb.schema_migrations WHERE migration_name = '063_credential_vault_binding_delete.sql';
COMMIT;
