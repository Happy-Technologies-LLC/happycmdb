// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-1427 migration 058 (planned internal IT services and their offerings) and its manual rollback on PGlite, as the
// NOSUPERUSER owner role cmdb_user, applied in the real order 008, 042, 043, 046, 058.
import { fork } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';

const host = fork(join(__dirname, '../../../../../api-server/src/rest/routes/__tests__/fixtures/pglite-host.cjs'), [],
  { serialization: 'advanced' });
let serial = 0;
const pending = new Map<number, { resolve: (rows: unknown[]) => void; reject: (error: Error) => void }>();
host.on('message', ({ id, rows, error, code }: { id: number; rows: unknown[]; error?: string; code?: string }) => {
  const reply = pending.get(id)!;
  pending.delete(id);
  if (error) reply.reject(Object.assign(new Error(error), { code }));
  else reply.resolve(rows);
});
function exec(sql: string): Promise<unknown[]> {
  const id = serial++;
  const { promise, resolve, reject } = Promise.withResolvers<unknown[]>();
  pending.set(id, { resolve, reject });
  host.send({ id, op: /^\s*SELECT/i.test(sql) ? 'query' : 'exec', sql, params: [] });
  return promise;
}
const migrations = join(__dirname, '..');
const file = (name: string) => readFileSync(join(migrations, name), 'utf8');
const migrate = (name: string) => exec(`BEGIN;\n${file(name)}\nCOMMIT;`);
const up = () => migrate('058_internal_it_planned_services_seed.sql');
const down = () => exec(file('rollback/058_internal_it_planned_services_seed.down.sql'));
const schema = file('001_complete_schema.sql');

const INTERNAL = '00000000-0000-0000-0000-000000000000';
const OTHER = '6a1d2c3b-4e5f-4a6b-8c7d-0e1f2a3b4c5d';
const CO1 = 'bs-11ab0f28-85c8-4494-b220-e90758c6219a';
const IAM = 'bs-ea0cc18a-823a-429b-9846-470882fbdfa3';
const TRIAGE = 'bs-a68f121b-8a18-45c9-8c67-634a3526efa2';
const ANSWERS = 'bs-d95bb0a3-e3a2-4107-b121-56b335d9439e';
const TRIAGE_OFFERING = 'so-b79e185a-aaf0-4cce-a64b-785af395de5f';
const ANSWERS_OFFERING = 'so-e653ad00-b69e-4c5e-bdc4-327d6e9c4c21';

const insertService = (id: string, name: string, org: string) => exec(`INSERT INTO dim_business_services
  (service_id, name, service_classification, tbm_tower, business_criticality, operational_status, organization_id)
  VALUES ('${id}', '${name}', 'application', 'application', 'low', 'active', '${org}')`);
const seeded = () => exec(`SELECT service_id, name, lifecycle, owner_principal_id, owned_by, organization_id
  FROM dim_business_services WHERE service_id IN ('${TRIAGE}', '${ANSWERS}') ORDER BY service_id`);
const offerings = () => exec(`SELECT offering_id, service_id, organization_id, name, audience, lifecycle, service_level, version
  FROM service_offerings ORDER BY offering_id`);
const fixed042 = () => Promise.all([
  exec(`SELECT * FROM dim_business_services WHERE service_id IN ('${CO1}', '${IAM}') ORDER BY service_id`),
  exec('SELECT * FROM business_service_dependencies')]);
// Back to the state after 042, 043 and 046: drops every 058 row and any fixture row.
async function reset() {
  await exec(`DELETE FROM service_offerings;
    DELETE FROM dim_business_services WHERE service_id NOT IN ('${CO1}', '${IAM}');
    DELETE FROM cmdb.schema_migrations;`);
}

beforeAll(async () => {
  const [{ db }] = await exec('SELECT current_database() AS db') as Array<{ db: string }>;
  await exec(`CREATE ROLE cmdb_user NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    GRANT CREATE ON DATABASE "${db}" TO cmdb_user; GRANT CREATE ON SCHEMA public TO cmdb_user; SET ROLE cmdb_user;
    CREATE SCHEMA cmdb; CREATE TABLE cmdb.schema_migrations (migration_name text PRIMARY KEY);`);
  expect(await exec('SELECT current_user AS name, rolsuper FROM pg_roles WHERE rolname = current_user'))
    .toEqual([{ name: 'cmdb_user', rolsuper: false }]);
}, 30000);
afterAll(() => host.kill());

it('creates nothing on a V2/V3 schema without dim_business_services', async () => {
  await up();
  expect(await exec(`SELECT to_regclass('public.dim_business_services') AS s, to_regclass('public.service_offerings') AS o`))
    .toEqual([{ s: null, o: null }]);
}, 30000);

describe('on the 001 business-service schema after 008, 042, 043 and 046', () => {
  beforeAll(async () => {
    await exec([schema.match(/CREATE TYPE audit_entity_type AS ENUM \([^;]*\);/)![0],
      schema.match(/CREATE TABLE IF NOT EXISTS dim_business_services \([\s\S]*?\n\);/)![0],
      schema.match(/CREATE TABLE IF NOT EXISTS business_service_dependencies \([\s\S]*?\n\);/)![0]].join('\n'));
    for (const name of ['008_business_service_organization_scope.sql', '042_co1_access_request_fulfilment_seed.sql',
      '043_business_service_record_c1.sql', '046_service_offerings.sql']) await migrate(name);
  }, 30000);
  afterEach(async () => {
    await exec('ROLLBACK').catch(() => undefined); // a rejected migration leaves its transaction open
    await reset();
  });

  it('is idempotent: four internal services, one planned internal offering per new service, 042 rows untouched', async () => {
    const before = await fixed042();
    expect(before[0]).toHaveLength(2);
    expect(before[1]).toHaveLength(1);
    await up();
    const afterFirst = await Promise.all([seeded(), offerings()]);
    await up();
    expect(await Promise.all([seeded(), offerings()])).toEqual(afterFirst);
    expect(await fixed042()).toEqual(before);

    expect(await exec(`SELECT service_id, lifecycle FROM dim_business_services WHERE organization_id = '${INTERNAL}'
      ORDER BY service_id`)).toEqual([
      { service_id: CO1, lifecycle: 'live' }, { service_id: IAM, lifecycle: 'live' },
      { service_id: TRIAGE, lifecycle: 'planned' }, { service_id: ANSWERS, lifecycle: 'planned' }]
      .sort((a, b) => a.service_id.localeCompare(b.service_id)));
    expect(await seeded()).toEqual([
      { service_id: TRIAGE, name: 'Incident triage', lifecycle: 'planned', owner_principal_id: null,
        owned_by: 'Internal IT', organization_id: INTERNAL },
      { service_id: ANSWERS, name: 'Service desk knowledge answers', lifecycle: 'planned', owner_principal_id: null,
        owned_by: 'Internal IT', organization_id: INTERNAL }]);
    expect(await offerings()).toEqual([
      { offering_id: TRIAGE_OFFERING, service_id: TRIAGE, organization_id: INTERNAL,
        name: 'Incident triage for internal teams', audience: 'internal', lifecycle: 'planned', service_level: {}, version: 1 },
      { offering_id: ANSWERS_OFFERING, service_id: ANSWERS, organization_id: INTERNAL,
        name: 'Service desk knowledge answers for internal teams', audience: 'internal', lifecycle: 'planned',
        service_level: {}, version: 1 }]);
  }, 30000);

  it('never overwrites an existing internal row with a seed id, and still creates its offering', async () => {
    await insertService(TRIAGE, 'Pre-existing name', INTERNAL);
    await up();
    expect(await exec(`SELECT name, metadata FROM dim_business_services WHERE service_id = '${TRIAGE}'`))
      .toEqual([{ name: 'Pre-existing name', metadata: null }]);
    expect((await offerings()).map((row) => (row as { offering_id: string }).offering_id))
      .toEqual([TRIAGE_OFFERING, ANSWERS_OFFERING]);
  }, 30000);

  it('rejects a seed service id in another organization and writes nothing for the other seed service', async () => {
    await insertService(TRIAGE, 'Foreign', OTHER);
    await expect(up()).rejects.toThrow(/seed ids exist outside the internal organization/);
    await exec('ROLLBACK');
    expect([await seeded(), await offerings()]).toEqual([
      [{ service_id: TRIAGE, name: 'Foreign', lifecycle: 'planned', owner_principal_id: null, owned_by: null,
        organization_id: OTHER }], []]);
  }, 30000);

  it('rejects a seed offering id that exists under another service and writes nothing', async () => {
    await insertService('bs-other', 'Other', OTHER);
    await exec(`INSERT INTO service_offerings (offering_id, service_id, organization_id, name)
      VALUES ('${ANSWERS_OFFERING}', 'bs-other', '${OTHER}', 'Foreign offering')`);
    await expect(up()).rejects.toThrow(/seed offering ids exist under another service/);
    await exec('ROLLBACK');
    expect(await seeded()).toEqual([]);
    expect(await offerings()).toEqual([expect.objectContaining({ offering_id: ANSWERS_OFFERING, service_id: 'bs-other' })]);
  }, 30000);

  it('rejects when service_offerings is absent while dim_business_services exists', async () => {
    await expect(exec(`BEGIN; DROP TABLE service_offerings;\n${file('058_internal_it_planned_services_seed.sql')}`))
      .rejects.toThrow(/service_offerings absent/);
    await exec('ROLLBACK'); // DDL is transactional: the table is back
    expect(await seeded()).toEqual([]);
    expect(await offerings()).toEqual([]);
  }, 30000);

  it('rolls back only what 058 seeded and its journal row, is idempotent, and re-applies to the same ids', async () => {
    const before = await fixed042();
    await up();
    const applied = await Promise.all([seeded(), offerings()]);
    await exec(`INSERT INTO cmdb.schema_migrations VALUES ('042_co1_access_request_fulfilment_seed.sql'),
      ('058_internal_it_planned_services_seed.sql')`);

    for (let run = 0; run < 2; run++) {
      await down();
      expect(await seeded()).toEqual([]);
      expect(await offerings()).toEqual([]);
      expect(await exec('SELECT migration_name FROM cmdb.schema_migrations'))
        .toEqual([{ migration_name: '042_co1_access_request_fulfilment_seed.sql' }]);
      expect(await fixed042()).toEqual(before);
    }
    await up();
    expect(await Promise.all([seeded(), offerings()])).toEqual(applied);
  }, 30000);

  it('rollback keeps a same-id row that does not carry the seed marker', async () => {
    await insertService(TRIAGE, 'Pre-existing name', INTERNAL);
    await up();
    await down();
    expect(await exec(`SELECT name FROM dim_business_services WHERE service_id = '${TRIAGE}'`))
      .toEqual([{ name: 'Pre-existing name' }]);
    expect(await offerings()).toEqual([]);
  }, 30000);
});
