-- Copyright 2026 Happy Technologies LLC
-- SPDX-License-Identifier: Apache-2.0

-- HAP-1427 (PoR S6): the planned internal IT services. Seeds into the internal organization
-- 00000000-0000-0000-0000-000000000000 (migration 008; shared with HappyHive's Default Organization), as 042 does:
--   bs-a68f121b-8a18-45c9-8c67-634a3526efa2  Incident triage                   offering so-b79e185a-aaf0-4cce-a64b-785af395de5f
--   bs-d95bb0a3-e3a2-4107-b121-56b335d9439e  Service desk knowledge answers    offering so-e653ad00-b69e-4c5e-bdc4-327d6e9c4c21
-- Both services are lifecycle 'planned' with one planned internal offering each. Founder ruling (2026-12-07):
-- owner_principal_id stays NULL and owned_by is 'Internal IT', as in 042; an admin sets the principal later (a move
-- to live or retiring needs one). 042's two services keep no offering here.
--
-- The ids are fixed (service_id 'bs-' + UUID v4, offering_id 'so-' + UUID v4), so the seed is idempotent: an existing
-- row with a seed id is never overwritten. Fail-closed: the migration aborts unless both service ids are
-- internal-organization services and each seed offering_id exists under exactly the expected service and
-- organization. The V2/V3 initdb has no dim_business_services (as 042): the seed is skipped with a NOTICE. With it
-- present but no service_offerings (046 always runs first) the schema is incomplete and the migration aborts.
-- No grants (042 and 046 cover the tables) and no audit_log write (042 writes none).
-- Manual rollback: rollback/058_internal_it_planned_services_seed.down.sql.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

DO $seed$
BEGIN
  IF to_regclass('public.dim_business_services') IS NULL THEN
    RAISE NOTICE '058 dim_business_services absent on initdb; no service to seed';
    RETURN;
  END IF;
  IF (SELECT relkind FROM pg_class WHERE oid = 'public.dim_business_services'::regclass) NOT IN ('r', 'p') THEN
    RAISE EXCEPTION '058 wrong object: dim_business_services';
  END IF;
  IF to_regclass('public.service_offerings') IS NULL THEN
    RAISE EXCEPTION '058 service_offerings absent: apply 046 first';
  END IF;
  IF (SELECT relkind FROM pg_class WHERE oid = 'public.service_offerings'::regclass) <> 'r' THEN
    RAISE EXCEPTION '058 wrong object: service_offerings';
  END IF;

  INSERT INTO dim_business_services (
    service_id, name, description, service_classification, tbm_tower, business_criticality, operational_status,
    lifecycle, service_type, owned_by, managed_by, support_group, category, tags, metadata, organization_id,
    owner_principal_id
  ) VALUES
    ('bs-a68f121b-8a18-45c9-8c67-634a3526efa2', 'Incident triage',
     'Receives, classifies and routes incidents reported by internal teams.',
     'end_user', 'end_user', 'high', 'active', 'planned', 'business', 'Internal IT', 'Internal IT',
     'Internal IT Service Desk', 'incident_management', ARRAY['por-s6', 'internal-it'],
     '{"seeded_by": "058_internal_it_planned_services_seed"}'::jsonb, '00000000-0000-0000-0000-000000000000', NULL),
    ('bs-d95bb0a3-e3a2-4107-b121-56b335d9439e', 'Service desk knowledge answers',
     'Answers internal teams'' questions from the service desk knowledge base.',
     'end_user', 'end_user', 'medium', 'active', 'planned', 'business', 'Internal IT', 'Internal IT',
     'Internal IT Service Desk', 'knowledge_management', ARRAY['por-s6', 'internal-it'],
     '{"seeded_by": "058_internal_it_planned_services_seed"}'::jsonb, '00000000-0000-0000-0000-000000000000', NULL)
  ON CONFLICT (service_id) DO NOTHING;

  IF (SELECT count(*) FROM dim_business_services
      WHERE service_id IN ('bs-a68f121b-8a18-45c9-8c67-634a3526efa2', 'bs-d95bb0a3-e3a2-4107-b121-56b335d9439e')
        AND organization_id = '00000000-0000-0000-0000-000000000000') <> 2 THEN
    RAISE EXCEPTION '058 seed ids exist outside the internal organization';
  END IF;

  INSERT INTO service_offerings (
    offering_id, organization_id, service_id, name, description, audience, lifecycle, service_level
  ) VALUES
    ('so-b79e185a-aaf0-4cce-a64b-785af395de5f', '00000000-0000-0000-0000-000000000000',
     'bs-a68f121b-8a18-45c9-8c67-634a3526efa2', 'Incident triage for internal teams',
     'Incident triage offered to internal teams.', 'internal', 'planned', '{}'::jsonb),
    ('so-e653ad00-b69e-4c5e-bdc4-327d6e9c4c21', '00000000-0000-0000-0000-000000000000',
     'bs-d95bb0a3-e3a2-4107-b121-56b335d9439e', 'Service desk knowledge answers for internal teams',
     'Service desk knowledge answers offered to internal teams.', 'internal', 'planned', '{}'::jsonb)
  ON CONFLICT (offering_id) DO NOTHING;

  IF (SELECT count(*) FROM service_offerings
      WHERE (offering_id, service_id, organization_id) IN (
        ('so-b79e185a-aaf0-4cce-a64b-785af395de5f', 'bs-a68f121b-8a18-45c9-8c67-634a3526efa2',
         '00000000-0000-0000-0000-000000000000'::uuid),
        ('so-e653ad00-b69e-4c5e-bdc4-327d6e9c4c21', 'bs-d95bb0a3-e3a2-4107-b121-56b335d9439e',
         '00000000-0000-0000-0000-000000000000'::uuid))) <> 2 THEN
    RAISE EXCEPTION '058 seed offering ids exist under another service';
  END IF;
END
$seed$;
