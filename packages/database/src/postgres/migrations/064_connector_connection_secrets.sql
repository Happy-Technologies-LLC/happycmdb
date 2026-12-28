-- Copyright 2026 Happy Technologies LLC
-- SPDX-License-Identifier: Apache-2.0

-- HAP-4188: secret connector connection fields are stored encrypted in connection_secrets (base64 envelope of a JSON
-- object); `connection` keeps the non-secret ones. The combined budget of 023 must still cover the values that moved,
-- and PostgreSQL cannot measure ciphertext, so the writer records the size of the plaintext object in the two counters:
-- its octet_length as jsonb::text, and its connector_jsonb_nodes without the root.
--
-- Additive and idempotent; the migrator records it in one transaction.
-- Manual rollback: rollback/064_connector_connection_secrets.down.sql.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

ALTER TABLE connector_configurations
  ADD COLUMN IF NOT EXISTS connection_secrets TEXT,
  ADD COLUMN IF NOT EXISTS connection_secrets_bytes INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS connection_secrets_nodes INTEGER NOT NULL DEFAULT 0;

-- NOT VALID as in 023: existing rows may exceed the limit; every later INSERT/UPDATE must satisfy it.
ALTER TABLE connector_configurations
  DROP CONSTRAINT IF EXISTS connector_config_json_budget,
  ADD CONSTRAINT connector_config_json_budget CHECK (
    octet_length(connection::text)
      + octet_length(COALESCE(options, '{}'::jsonb)::text)
      + octet_length(COALESCE(resource_configs, '{}'::jsonb)::text)
      + connection_secrets_bytes <= 65536
    AND public.connector_jsonb_nodes(connection)
      + public.connector_jsonb_nodes(COALESCE(options, '{}'::jsonb))
      + public.connector_jsonb_nodes(COALESCE(resource_configs, '{}'::jsonb))
      + connection_secrets_nodes <= 4096
  ) NOT VALID;
