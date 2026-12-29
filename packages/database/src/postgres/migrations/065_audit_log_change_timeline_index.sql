-- Copyright 2026 Happy Technologies LLC
-- SPDX-License-Identifier: Apache-2.0

-- HAP-4193: GET /analytics/change-timeline counts one organization's CI rows of audit_log in a time range. No earlier
-- index has organization_id, so the plan reads every audit_log chunk of the range sequentially.
--
-- Additive and idempotent; the migrator records it in one transaction. The build blocks audit_log writes (every
-- journaled CI write) until it commits. A build longer than the statement timeout aborts with nothing changed: create
-- idx_audit_log_ci_org_timestamp with this definition in a maintenance window, then re-run (IF NOT EXISTS skips it).
-- Manual rollback: rollback/065_audit_log_change_timeline_index.down.sql.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

CREATE INDEX IF NOT EXISTS idx_audit_log_ci_org_timestamp
  ON public.audit_log (organization_id, timestamp)
  WHERE entity_type = 'CI';
