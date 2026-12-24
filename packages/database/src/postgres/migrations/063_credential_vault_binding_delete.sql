-- Copyright 2026 Happy Technologies LLC
-- SPDX-License-Identifier: Apache-2.0

-- HAP-3609: DELETE /api/v1/vault-binding removes an organization's row, the encrypted AppRole secret_id with it, so the
-- app logins (cmdb_user, cmdb_app) that exist need DELETE on credential_vault_bindings. Nothing changes on
-- credential_secret_ref_events: the use audit stays append-only.
--
-- Additive and idempotent; the migrator records it in one transaction.
-- Manual rollback: rollback/063_credential_vault_binding_delete.down.sql.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

DO $hap3609$
DECLARE
  app_login text;
BEGIN
  FOREACH app_login IN ARRAY ARRAY['cmdb_user', 'cmdb_app'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app_login) THEN
      EXECUTE format('GRANT DELETE ON public.credential_vault_bindings TO %I', app_login);
    END IF;
  END LOOP;
END
$hap3609$;
