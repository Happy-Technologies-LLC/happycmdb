-- Copyright 2026 Happy Technologies LLC
-- SPDX-License-Identifier: Apache-2.0

-- HAP-3525: Vault-held discovery secrets. A `secret_ref` credential (credentials table, SSH protocols) stores a reference
-- (provider, path, field) and never the value; the resolver (SecretRefResolver) reads the value from the tenant's own Vault
-- KV v2 (or OpenBao) at use time, with the organization's AppRole, and writes one audit row per use.
--   credential_vault_bindings    ONE binding per organization (organization_id is the key): where that tenant's Vault is, the
--                                KV and AppRole mounts, the AppRole role_id, the AppRole secret_id in the credential AES
--                                envelope (secret_id_enc; a plain string is refused), and the path prefix every reference of
--                                that tenant must lie under. The app logins may SELECT, INSERT and UPDATE; never DELETE.
--   credential_secret_ref_events append-only audit of every use: the reference (provider, path, field), the collector and
--                                target that asked, the outcome and, for a refusal, a short reason code. No column can hold
--                                a secret value, token or secret_id. The app logins may SELECT and INSERT only.
-- No FKs: organizations and credentials live elsewhere (precedent 054, 059); a credential id of another tenant is audited
-- under the caller's organization and never matched. Tenancy is the organization_id column and the org predicate of
-- every query in credential-services/vault-binding.service.ts and secret-ref-resolver.service.ts (no RLS here).
-- Grants: per table, to the app logins that exist (cmdb_user, cmdb_app). As 046/047/048/054/056/059, rollback/045 also
-- un-records 060 so the migrator re-grants cmdb_app on the way back.
--
-- Additive and idempotent; the migrator records it in one transaction. A wrong relation kind aborts.
-- Manual rollback: rollback/060_credential_vault_bindings.down.sql.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

DO $hap3525$
DECLARE
  app_login text;
  tbl text;
BEGIN
  -- NULL (no such relation) is not <> 'r', so only a wrong existing object aborts.
  FOREACH tbl IN ARRAY ARRAY['credential_vault_bindings', 'credential_secret_ref_events'] LOOP
    IF (SELECT relkind FROM pg_class WHERE oid = to_regclass('public.' || tbl)) <> 'r' THEN
      RAISE EXCEPTION 'HAP-3525 wrong object: %', tbl;
    END IF;
  END LOOP;

  CREATE TABLE IF NOT EXISTS public.credential_vault_bindings (
    organization_id UUID PRIMARY KEY,
    address TEXT NOT NULL,
    kv_mount TEXT NOT NULL,
    approle_mount TEXT NOT NULL DEFAULT 'approle',
    role_id TEXT NOT NULL,
    secret_id_enc JSONB NOT NULL,
    path_prefix TEXT NOT NULL,
    created_by VARCHAR(255) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT credential_vault_bindings_address CHECK (address ~ '^https?://[^/?#@]+(/[^?#@]*)?$'),
    CONSTRAINT credential_vault_bindings_kv_mount CHECK (kv_mount ~ '^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$'),
    CONSTRAINT credential_vault_bindings_approle_mount CHECK (approle_mount ~ '^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$'),
    CONSTRAINT credential_vault_bindings_role_id_len CHECK (char_length(role_id) BETWEEN 1 AND 256),
    CONSTRAINT credential_vault_bindings_path_prefix CHECK (
      char_length(path_prefix) BETWEEN 1 AND 512
      AND path_prefix !~ '^/' AND path_prefix !~ '/$'
      AND path_prefix !~ '(^|/)\.\.(/|$)'
      AND position('//' IN path_prefix) = 0),
    CONSTRAINT credential_vault_bindings_secret_id_enc CHECK (
      jsonb_typeof(secret_id_enc) = 'object' AND secret_id_enc ? 'iv' AND secret_id_enc ? 'encryptedData' AND secret_id_enc ? 'authTag')
  );

  CREATE TABLE IF NOT EXISTS public.credential_secret_ref_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL,
    credential_id UUID NOT NULL,
    provider TEXT,
    path TEXT,
    field TEXT,
    collector TEXT NOT NULL,
    target TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('resolved', 'unresolved')),
    reason_code TEXT CHECK (reason_code ~ '^[a-z_]{1,48}$'),
    at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT credential_secret_ref_events_collector_len CHECK (char_length(collector) BETWEEN 1 AND 256),
    CONSTRAINT credential_secret_ref_events_target_len CHECK (char_length(target) BETWEEN 1 AND 256),
    CONSTRAINT credential_secret_ref_events_reason CHECK ((outcome = 'resolved') = (reason_code IS NULL))
  );
  CREATE INDEX IF NOT EXISTS credential_secret_ref_events_org_at ON public.credential_secret_ref_events (organization_id, at);

  REVOKE ALL ON public.credential_vault_bindings, public.credential_secret_ref_events FROM PUBLIC;
  FOREACH app_login IN ARRAY ARRAY['cmdb_user', 'cmdb_app'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app_login) THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON public.credential_vault_bindings TO %I', app_login);
      EXECUTE format('GRANT SELECT, INSERT ON public.credential_secret_ref_events TO %I', app_login);
    END IF;
  END LOOP;
END
$hap3525$;
