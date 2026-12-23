-- Copyright 2026 Happy Technologies LLC
-- SPDX-License-Identifier: Apache-2.0

-- Rollback for 062_ai_pattern_license_apache.sql. MANUAL ONLY; not authorized for any environment without a separate
-- named instruction. Restores the 'MIT' column default and removes the 062 journal row. Row values stay as they are: the
-- shipped patterns are Apache-2.0, no code depends on the old label, and the rows 062 changed cannot be told apart from
-- shipped rows inserted as Apache-2.0. Re-applying 062 is safe.
-- Run: psql -v ON_ERROR_STOP=1 -f 062_ai_pattern_license_apache.down.sql
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
ALTER TABLE ai_discovery_patterns ALTER COLUMN license SET DEFAULT 'MIT';
DELETE FROM cmdb.schema_migrations WHERE migration_name = '062_ai_pattern_license_apache.sql';
COMMIT;
