-- Copyright 2026 Happy Technologies LLC
-- SPDX-License-Identifier: Apache-2.0

-- HAP-1448 (AAI S5): a per-tenant, read-only index of HIVE C6 receipts, projected by the receipts sync
-- (discovery-engine ai-sync/c6-receipt-run.ts). It stores the identity of a receipt and what it says about a release run,
-- never the receipt: no body, no prev_receipt_hash, no config_digest and no signer key column (rebuild equality must hold
-- over every stored column, so there is no other timestamp either).
--   key                  (organization_id, receipt_id): insert-if-absent, a stored row is never edited by the sync.
--   outcome_status       a short token (^[a-z_]{1,32}$); the sync applies no closed list, C6 owns its vocabulary.
--   signed_by, signed_at the receipt's signer (C6 `signer`) and signing time.
--   projection_as_of     the `as_of` of the C6 page the row came from; the only column a rebuild may change.
-- No FKs: organizations live elsewhere (precedent 054). Tenancy is the organization_id column and the org predicate of
-- every query in ai-inventory/ai-receipt-index.ts (no RLS here).
-- Grants: SELECT, INSERT only to the app logins that exist (cmdb_user, cmdb_app; per-table, as 047 and 056). There is no
-- UPDATE/DELETE/TRUNCATE trigger: a rebuild deletes an organization's rows as the migration owner (rebuild-ai-receipt-index.ts),
-- which the app logins' grants already forbid. As 046/047/048/054/056, rollback/045 also un-records 059 so the migrator
-- re-grants cmdb_app on the way back.
--
-- Additive and idempotent; the migrator records it in one transaction. A wrong relation kind aborts.
-- Manual rollback: rollback/059_ai_receipt_index.down.sql.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

DO $hap1448$
DECLARE
  app_login text;
BEGIN
  -- NULL (no such relation) is not <> 'r', so only a wrong existing object aborts.
  IF (SELECT relkind FROM pg_class WHERE oid = to_regclass('public.ai_receipt_index')) <> 'r' THEN
    RAISE EXCEPTION 'HAP-1448 wrong object: ai_receipt_index';
  END IF;

  CREATE TABLE IF NOT EXISTS public.ai_receipt_index (
    organization_id UUID NOT NULL,
    receipt_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    service_id TEXT NOT NULL,
    release_digest TEXT NOT NULL,
    run_id TEXT NOT NULL,
    outcome_status TEXT NOT NULL,
    signed_by TEXT NOT NULL,
    signed_at TIMESTAMPTZ NOT NULL,
    projection_as_of TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (organization_id, receipt_id),
    CONSTRAINT ai_receipt_index_release_digest CHECK (release_digest ~ '^sha256:[0-9a-f]{64}$'),
    CONSTRAINT ai_receipt_index_outcome_status CHECK (outcome_status ~ '^[a-z_]{1,32}$'),
    CONSTRAINT ai_receipt_index_receipt_id_len CHECK (char_length(receipt_id) BETWEEN 1 AND 256),
    CONSTRAINT ai_receipt_index_request_id_len CHECK (char_length(request_id) BETWEEN 1 AND 256),
    CONSTRAINT ai_receipt_index_service_id_len CHECK (char_length(service_id) BETWEEN 1 AND 256),
    CONSTRAINT ai_receipt_index_run_id_len CHECK (char_length(run_id) BETWEEN 1 AND 256),
    CONSTRAINT ai_receipt_index_signed_by_len CHECK (char_length(signed_by) BETWEEN 1 AND 256)
  );
  CREATE INDEX IF NOT EXISTS ai_receipt_index_org_signed_at ON public.ai_receipt_index (organization_id, signed_at);

  REVOKE ALL ON public.ai_receipt_index FROM PUBLIC;
  FOREACH app_login IN ARRAY ARRAY['cmdb_user', 'cmdb_app'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app_login) THEN
      EXECUTE format('GRANT SELECT, INSERT ON public.ai_receipt_index TO %I', app_login);
    END IF;
  END LOOP;
END
$hap1448$;
