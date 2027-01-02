-- Copyright 2026 Happy Technologies LLC
-- SPDX-License-Identifier: Apache-2.0

-- HAP-4349 (discovery cutover L1, docs/discovery-cutover-design.md sections b and d): the state the admission gates and
-- kill switches read and write. Every switch starts off; nothing is backfilled.
--   discovery_definitions        schedule approval of one definition (schedule_enabled, by, at, and the approved
--                                definition revision). An update that changes the revision clears all four.
--   discovery_tenant_switches    one organization's discovery switch; no row means off.
--   discovery_switch_history     append only: each accepted switch change of a scope (the organization id), timed by
--                                the database clock.
--   discovery_audit_outbox       a stop (organization switch off, schedule disable) still to be appended to the audit
--                                chain, so stopping never depends on the chain. The API drains it (DELETE ... RETURNING).
--   audit_entity_type DISCOVERY  the entity type of those chain entries.
-- Grants to the app logins that exist (cmdb_user, cmdb_app), per table: switches SELECT, INSERT, UPDATE; history
-- SELECT, INSERT; outbox SELECT, INSERT, DELETE. rollback/045 un-records 066 so the migrator re-grants cmdb_app.
--
-- Additive and idempotent; the migrator records it in one transaction. Manual rollback:
-- rollback/066_discovery_admission_switches.down.sql (refuses while the outbox holds a row; the enum value stays).
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

ALTER TABLE public.discovery_definitions
  ADD COLUMN IF NOT EXISTS schedule_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS schedule_enabled_by TEXT,
  ADD COLUMN IF NOT EXISTS schedule_enabled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS approved_revision TEXT;

CREATE TABLE IF NOT EXISTS public.discovery_tenant_switches (
  organization_id UUID PRIMARY KEY,
  enabled BOOLEAN NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS public.discovery_switch_history (
  scope TEXT NOT NULL,
  enabled BOOLEAN NOT NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS discovery_switch_history_scope_changed_at
  ON public.discovery_switch_history (scope, changed_at);

CREATE TABLE IF NOT EXISTS public.discovery_audit_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor TEXT NOT NULL,
  organization_id UUID NOT NULL,
  action TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  ip_address INET,
  user_agent TEXT
);

DO $hap4349$
DECLARE
  app_login text;
BEGIN
  -- Enum values cannot be used in the transaction that adds them; nothing here writes audit_log.
  IF to_regtype('public.audit_entity_type') IS NOT NULL THEN
    ALTER TYPE public.audit_entity_type ADD VALUE IF NOT EXISTS 'DISCOVERY';
  END IF;

  REVOKE ALL ON public.discovery_tenant_switches, public.discovery_switch_history, public.discovery_audit_outbox FROM PUBLIC;
  FOREACH app_login IN ARRAY ARRAY['cmdb_user', 'cmdb_app'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app_login) THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON public.discovery_tenant_switches TO %I', app_login);
      EXECUTE format('GRANT SELECT, INSERT ON public.discovery_switch_history TO %I', app_login);
      EXECUTE format('GRANT SELECT, INSERT, DELETE ON public.discovery_audit_outbox TO %I', app_login);
    END IF;
  END LOOP;
END
$hap4349$;
