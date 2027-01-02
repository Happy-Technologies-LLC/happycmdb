-- HAP-1562 (D42): provisions the Build01 staging API login cmdb_app. Run by the `app-login` Compose service (profile
-- migrate) as the owner login, before every migrator run. Idempotent: creates cmdb_app when missing, then re-asserts
-- its attributes. It never reads or sends a password (HAP-1575): the `app-login-password` service sets it afterwards as a
-- pre-hashed SCRAM-SHA-256 verifier computed in the api-server image, so the plaintext never reaches the server as SQL text.
-- Errors are terse (no statement text) and this session does not log statements.
-- When 045 is already applied, 045 and the per-table grants of 046, 047, 048, 054, 056, 059, 060, 063 and 066 are re-applied (idempotent), so a
-- re-created cmdb_app is never left bare (HAP-2126).
-- One transaction with the guard first (HAP-1575): a refused run changes nothing. It refuses (error `app-login: ...`) when cmdb_app is
-- a member of another role or owns any object.
-- Rollback mode: when the API is configured to use the owner login (POSTGRES_APP_USER=<owner>), this does nothing.
\set ON_ERROR_STOP on
\set VERBOSITY terse
\set QUIET on
\getenv app_login APP_LOGIN
-- Superuser-only settings (the owner is the image's bootstrap superuser), first: kept as defence in depth for the statements below.
SET log_statement = 'none';
SET log_min_duration_statement = -1;
SET log_min_error_statement = 'panic';

SELECT :'app_login' = current_user AS rollback_mode \gset
\if :rollback_mode
  \echo 'app-login: the API uses the owner login (rollback mode); nothing to provision'
  \quit
\endif
SELECT :'app_login' <> 'cmdb_app' AS wrong_login \gset
\if :wrong_login
  DO $$ BEGIN RAISE EXCEPTION 'app-login: POSTGRES_APP_USER must be cmdb_app, or the owner login to roll back'; END $$;
\endif

-- One transaction, guard first: a refused run (the guard raises, psql stops, the session ends) commits nothing, so it can never
-- leave a LOGIN-capable cmdb_app that the guard just declared unfit, and the check and the changes see the same snapshot.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cmdb_app') AS creating \gset

-- A member of another role could act as that role (and as a table owner), and an owner of any object holds every privilege on it
-- and can grant it onward: refuse instead of guessing which to drop. pg_shdepend records the ownership of every object kind
-- (relation, schema, function, type, operator, foreign data wrapper, event trigger, database, tablespace ...); the predicate is the
-- one of cmdb_app_owned_objects_sql in deploy/cmdb-app-grant-checks.sh.
DO $hap1575guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cmdb_app') THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member = 'cmdb_app'::regrole) THEN
    RAISE EXCEPTION 'app-login: cmdb_app is a member of another role; revoke that membership first';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_shdepend d
              WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = 'cmdb_app'::regrole AND d.deptype = 'o'
                AND d.dbid IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))) THEN
    RAISE EXCEPTION 'app-login: cmdb_app owns an object; reassign it to the owner login first';
  END IF;
END
$hap1575guard$;

\if :creating
  CREATE ROLE cmdb_app;
\endif
ALTER ROLE cmdb_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

SELECT to_regclass('cmdb.schema_migrations') IS NOT NULL AS has_ledger \gset
\if :has_ledger
  SELECT EXISTS (SELECT 1 FROM cmdb.schema_migrations WHERE migration_name = '045_staging_app_login_acl.sql') AS has_045 \gset
  \if :has_045
    \ir 045_staging_app_login_acl.sql
    DO $hap2126$
    DECLARE g record;
    BEGIN
      -- Grants that 046, 047, 048, 054, 056, 059, 060, 063 and 066 give the app logins; a re-created cmdb_app lacks them (045 does not cover
      -- them and the migrator never re-runs a recorded migration). A table not yet migrated is absent: its row does
      -- nothing and the migrator's own grant comes later. Exactly the migrations' grants, never broader: the
      -- append-only-for-the-app tables (048's two, the receipts, the KPI snapshots, the receipt index, the secret_ref events and the switch
      -- history) and the discovery audit outbox get no UPDATE. DELETE only on the Vault bindings (063) and the outbox (066, the drainer's claim); nothing here grants TRUNCATE.
      FOR g IN SELECT * FROM (VALUES
        ('public.service_offerings',              'SELECT, INSERT, UPDATE'),
        ('public.ai_sync_cursors',                'SELECT, INSERT, UPDATE'),
        ('public.portfolio_imports',              'SELECT, INSERT'),
        ('public.portfolio_import_map',           'SELECT, INSERT'),
        ('public.relationship_evidence_receipts', 'SELECT, INSERT'),
        ('public.estate_kpi_snapshots',           'SELECT, INSERT'),
        ('public.ai_receipt_index',               'SELECT, INSERT'),
        ('public.credential_vault_bindings',      'SELECT, INSERT, UPDATE, DELETE'),
        ('public.credential_secret_ref_events',   'SELECT, INSERT'),
        ('public.discovery_tenant_switches',      'SELECT, INSERT, UPDATE'),
        ('public.discovery_switch_history',       'SELECT, INSERT'),
        ('public.discovery_audit_outbox',         'SELECT, INSERT, DELETE')
      ) AS t(rel, privs) LOOP
        IF to_regclass(g.rel) IS NOT NULL THEN
          EXECUTE format('GRANT %s ON %s TO cmdb_app', g.privs, g.rel);
        END IF;
      END LOOP;
    END
    $hap2126$;
  \endif
\endif
COMMIT;
\echo 'app-login: cmdb_app is a NOSUPERUSER, NOCREATEDB, NOCREATEROLE login that owns nothing'
