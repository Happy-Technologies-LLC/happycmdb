-- Copyright 2026 Happy Technologies LLC
-- SPDX-License-Identifier: Apache-2.0

-- HAP-3966: ai_discovery_patterns.license defaulted to 'MIT' (003_z), so HappyCMDB's own shipped patterns, and every
-- pattern saved without a license, were labelled MIT. Drop the default (no license declared reads NULL) and relabel the
-- shipped patterns (packages/ai-discovery/schema.sql and patterns/industry-patterns.sql) as Apache-2.0.
--
-- Only a shipped row still saying 'MIT' changes: a shipped pattern_id, authored by the shipped inserts, owned by no
-- organization. Releases up to the 2026-06-19 rebrand (v3.0.0 among them) inserted the same patterns as 'configbuddy'
-- and 'configbuddy-team'. Any other row keeps its license, which may really be MIT. Idempotent.
-- Manual rollback: rollback/062_ai_pattern_license_apache.down.sql.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

ALTER TABLE ai_discovery_patterns ALTER COLUMN license DROP DEFAULT;

UPDATE ai_discovery_patterns
SET license = 'Apache-2.0'
WHERE license = 'MIT'
  AND organization_id IS NULL
  AND author IN ('happycmdb', 'happycmdb-team', 'configbuddy', 'configbuddy-team')
  AND pattern_id IN (
    'spring-boot-actuator',
    'nodejs-express',
    'postgresql-database',
    'mongodb-database',
    'redis-cache',
    'nginx-webserver',
    'docker-engine',
    'elasticsearch',
    'rabbitmq'
  );
