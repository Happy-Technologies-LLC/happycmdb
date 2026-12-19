-- Copyright 2026 Happy Technologies LLC
-- SPDX-License-Identifier: Apache-2.0

-- HAP-1427 (PoR S6): the one live internal offering of "Access request fulfilment". Seeds into the internal
-- organization 00000000-0000-0000-0000-000000000000 (migration 008; shared with HappyHive's Default Organization):
--   bs-11ab0f28-85c8-4494-b220-e90758c6219a  Access request fulfilment (042)   offering so-975e216f-e1c6-4c78-ae07-5a126dfa569e
-- With 058's two planned services, each portfolio service then has exactly one offering. Founder ruling (2026-12-18):
-- "Identity and access management" (042) stays a platform dependency outside the three portfolio services and gets no
-- offering. Founder ruling (2026-12-07): owner_principal_id stays NULL and owned_by stays 'Internal IT'; an admin sets
-- the principal later. This migration changes no dim_business_services row.
--
-- The offering id is fixed ('so-' + UUID v4), so the seed is idempotent: an existing row with that id is never
-- overwritten, even if an admin changed or retired it. Fail-closed: the migration aborts unless the 042 service is a
-- live internal-organization service (an offering can be live only under a live service; the service is not re-created
-- here) and the seed offering_id exists under exactly that service and organization. The V2/V3 initdb has no
-- dim_business_services (as 042 and 058): the seed is skipped with a NOTICE. With it present but no service_offerings
-- (046 always runs first) the schema is incomplete and the migration aborts.
-- No grants (046 covers the table) and no audit_log write (042 and 058 write none).
-- Manual rollback: rollback/061_access_request_offering_seed.down.sql.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

DO $seed$
BEGIN
  IF to_regclass('public.dim_business_services') IS NULL THEN
    RAISE NOTICE '061 dim_business_services absent on initdb; no service to seed';
    RETURN;
  END IF;
  IF (SELECT relkind FROM pg_class WHERE oid = 'public.dim_business_services'::regclass) NOT IN ('r', 'p') THEN
    RAISE EXCEPTION '061 wrong object: dim_business_services';
  END IF;
  IF to_regclass('public.service_offerings') IS NULL THEN
    RAISE EXCEPTION '061 service_offerings absent: apply 046 first';
  END IF;
  IF (SELECT relkind FROM pg_class WHERE oid = 'public.service_offerings'::regclass) <> 'r' THEN
    RAISE EXCEPTION '061 wrong object: service_offerings';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM dim_business_services
                 WHERE service_id = 'bs-11ab0f28-85c8-4494-b220-e90758c6219a'
                   AND organization_id = '00000000-0000-0000-0000-000000000000'
                   AND lifecycle = 'live') THEN
    RAISE EXCEPTION '061 Access request fulfilment is not a live internal service';
  END IF;

  INSERT INTO service_offerings (
    offering_id, organization_id, service_id, name, description, audience, lifecycle, service_level
  ) VALUES
    ('so-975e216f-e1c6-4c78-ae07-5a126dfa569e', '00000000-0000-0000-0000-000000000000',
     'bs-11ab0f28-85c8-4494-b220-e90758c6219a', 'Access request fulfilment for internal teams',
     'Access request fulfilment offered to internal teams.', 'internal', 'live', '{}'::jsonb)
  ON CONFLICT (offering_id) DO NOTHING;

  IF NOT EXISTS (SELECT 1 FROM service_offerings
                 WHERE offering_id = 'so-975e216f-e1c6-4c78-ae07-5a126dfa569e'
                   AND service_id = 'bs-11ab0f28-85c8-4494-b220-e90758c6219a'
                   AND organization_id = '00000000-0000-0000-0000-000000000000') THEN
    RAISE EXCEPTION '061 seed offering id exists under another service';
  END IF;
END
$seed$;
