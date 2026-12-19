// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-1427 migration 061 (the live internal offering of Access request fulfilment) and its manual rollback on PGlite, as
// the NOSUPERUSER owner role cmdb_user, applied in the real order 008, 042, 043, 046, 058, 061.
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
const up = () => migrate('061_access_request_offering_seed.sql');
const down = () => exec(file('rollback/061_access_request_offering_seed.down.sql'));
const schema = file('001_complete_schema.sql');

const INTERNAL = '00000000-0000-0000-0000-000000000000';
const OTHER = '6a1d2c3b-4e5f-4a6b-8c7d-0e1f2a3b4c5d';
const CO1 = 'bs-11ab0f28-85c8-4494-b220-e90758c6219a';
const IAM = 'bs-ea0cc18a-823a-429b-9846-470882fbdfa3';
const TRIAGE = 'bs-a68f121b-8a18-45c9-8c67-634a3526efa2';
const ANSWERS = 'bs-d95bb0a3-e3a2-4107-b121-56b335d9439e';
const CO1_OFFERING = 'so-975e216f-e1c6-4c78-ae07-5a126dfa569e';
const TRIAGE_OFFERING = 'so-b79e185a-aaf0-4cce-a64b-785af395de5f';
const ANSWERS_OFFERING = 'so-e653ad00-b69e-4c5e-bdc4-327d6e9c4c21';

const insertService = (id: string, name: string, org: string) => exec(`INSERT INTO dim_business_services
  (service_id, name, service_classification, tbm_tower, business_criticality, operational_status, organization_id)
  VALUES ('${id}', '${name}', 'application', 'application', 'low', 'active', '${org}')`);
const services = () => exec('SELECT * FROM dim_business_services ORDER BY service_id');
const offerings = () => exec('SELECT * FROM service_offerings ORDER BY offering_id');
const dependencies = () => exec('SELECT * FROM business_service_dependencies');
const journal = () => exec('SELECT migration_name FROM cmdb.schema_migrations ORDER BY migration_name');
const state = () => Promise.all([services(), offerings(), dependencies()]);
// Back to the state after 008, 042, 043, 046 and 058: drops every row and re-seeds (042, 043 and 058 are idempotent).
async function reset() {
  await exec(`DELETE FROM service_offerings; DELETE FROM business_service_dependencies; DELETE FROM dim_business_services;
    DELETE FROM cmdb.schema_migrations;`);
  for (const name of ['042_co1_access_request_fulfilment_seed.sql', '043_business_service_record_c1.sql',
    '058_internal_it_planned_services_seed.sql']) await migrate(name);
  // 043's backfill only fills a NULL lifecycle; a row re-seeded by 042 after 043's column exists takes the column default.
  await exec(`UPDATE dim_business_services SET lifecycle = 'live' WHERE service_id IN ('${CO1}', '${IAM}')`);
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

describe('on the 001 business-service schema after 008, 042, 043, 046 and 058', () => {
  beforeAll(async () => {
    await exec([schema.match(/CREATE TYPE audit_entity_type AS ENUM \([^;]*\);/)![0],
      schema.match(/CREATE TABLE IF NOT EXISTS dim_business_services \([\s\S]*?\n\);/)![0],
      schema.match(/CREATE TABLE IF NOT EXISTS business_service_dependencies \([\s\S]*?\n\);/)![0]].join('\n'));
    for (const name of ['008_business_service_organization_scope.sql', '042_co1_access_request_fulfilment_seed.sql',
      '043_business_service_record_c1.sql', '046_service_offerings.sql']) await migrate(name);
  }, 30000);
  beforeEach(async () => {
    await exec('ROLLBACK').catch(() => undefined);
    await reset();
  });
  afterEach(async () => {
    await exec('ROLLBACK').catch(() => undefined); // a rejected migration leaves its transaction open
  });

  it('gives each of the three portfolio services exactly one offering and Identity and access management none', async () => {
    expect(await offerings()).toHaveLength(2);
    await up();
    expect(await exec(`SELECT offering_id, service_id, organization_id, name, audience, lifecycle, service_level, version
      FROM service_offerings WHERE organization_id = '${INTERNAL}' ORDER BY offering_id`)).toEqual([
      { offering_id: CO1_OFFERING, service_id: CO1, organization_id: INTERNAL,
        name: 'Access request fulfilment for internal teams', audience: 'internal', lifecycle: 'live',
        service_level: {}, version: 1 },
      { offering_id: TRIAGE_OFFERING, service_id: TRIAGE, organization_id: INTERNAL,
        name: 'Incident triage for internal teams', audience: 'internal', lifecycle: 'planned', service_level: {}, version: 1 },
      { offering_id: ANSWERS_OFFERING, service_id: ANSWERS, organization_id: INTERNAL,
        name: 'Service desk knowledge answers for internal teams', audience: 'internal', lifecycle: 'planned',
        service_level: {}, version: 1 }].sort((a, b) => a.offering_id.localeCompare(b.offering_id)));
    expect(await exec(`SELECT service_id, count(*)::int AS offerings FROM service_offerings
      WHERE organization_id = '${INTERNAL}' GROUP BY service_id ORDER BY service_id`)).toEqual([
      { service_id: CO1, offerings: 1 }, { service_id: TRIAGE, offerings: 1 }, { service_id: ANSWERS, offerings: 1 }]
      .sort((a, b) => a.service_id.localeCompare(b.service_id)));
    expect(await exec(`SELECT count(*)::int AS n FROM service_offerings WHERE service_id = '${IAM}'`)).toEqual([{ n: 0 }]);
  }, 30000);

  it('is idempotent: a second run changes no offering or service row', async () => {
    await up();
    const afterFirst = await state();
    await up();
    expect(await state()).toEqual(afterFirst);
  }, 30000);

  it('modifies no service row: owner principal unset, Internal IT, live, same version and updated_at', async () => {
    const before = await Promise.all([services(), dependencies()]);
    expect(await exec(`SELECT owner_principal_id, owned_by, lifecycle FROM dim_business_services WHERE service_id = '${CO1}'`))
      .toEqual([{ owner_principal_id: null, owned_by: 'Internal IT', lifecycle: 'live' }]);
    await up();
    expect(await Promise.all([services(), dependencies()])).toEqual(before);
  }, 30000);

  it('never overwrites an existing row with the seed offering id', async () => {
    await exec(`INSERT INTO service_offerings (offering_id, service_id, organization_id, name, lifecycle)
      VALUES ('${CO1_OFFERING}', '${CO1}', '${INTERNAL}', 'Admin renamed', 'retired')`);
    const before = await offerings();
    await up();
    expect(await offerings()).toEqual(before);
    expect(await exec(`SELECT name, lifecycle FROM service_offerings WHERE offering_id = '${CO1_OFFERING}'`))
      .toEqual([{ name: 'Admin renamed', lifecycle: 'retired' }]);
  }, 30000);

  it('rejects a seed offering id that exists under another service and organization, and writes nothing', async () => {
    await insertService('bs-other', 'Other', OTHER);
    await exec(`INSERT INTO service_offerings (offering_id, service_id, organization_id, name)
      VALUES ('${CO1_OFFERING}', 'bs-other', '${OTHER}', 'Foreign offering')`);
    const before = await state();
    await expect(up()).rejects.toThrow(/seed offering id exists under another service/);
    await exec('ROLLBACK');
    expect(await state()).toEqual(before);
  }, 30000);

  describe.each([
    ['absent', async () => {
      await exec(`DELETE FROM service_offerings; DELETE FROM business_service_dependencies WHERE service_id = '${CO1}'
        OR depends_on_service_id = '${CO1}'; DELETE FROM dim_business_services WHERE service_id = '${CO1}'`);
    }],
    ['retiring', () => exec(`UPDATE dim_business_services SET lifecycle = 'retiring', owner_principal_id = 'test-owner-1'
      WHERE service_id = '${CO1}'`)],
    ['owned by another organization', () => exec(`UPDATE dim_business_services SET organization_id = '${OTHER}'
      WHERE service_id = '${CO1}'`)],
  ])('when Access request fulfilment is %s', (_label, arrange) => {
    it('aborts and writes no offering', async () => {
      await arrange();
      const before = await state();
      await expect(up()).rejects.toThrow(/not a live internal service/);
      await exec('ROLLBACK');
      expect(await state()).toEqual(before);
      expect(await exec(`SELECT count(*)::int AS n FROM service_offerings WHERE offering_id = '${CO1_OFFERING}'`))
        .toEqual([{ n: 0 }]);
    }, 30000);
  });

  it('rejects when service_offerings is absent while dim_business_services exists', async () => {
    const before = await state();
    await expect(exec(`BEGIN; DROP TABLE service_offerings;\n${file('061_access_request_offering_seed.sql')}`))
      .rejects.toThrow(/service_offerings absent/);
    await exec('ROLLBACK'); // DDL is transactional: the table is back
    expect(await state()).toEqual(before);
  }, 30000);

  it('rolls back only the 061 offering and its journal row, is idempotent, and re-applies to the same rows', async () => {
    const after058 = await state();
    await up();
    const applied = await state();
    expect(applied[1]).toHaveLength(3);
    await exec(`INSERT INTO cmdb.schema_migrations VALUES ('042_co1_access_request_fulfilment_seed.sql'),
      ('058_internal_it_planned_services_seed.sql'), ('061_access_request_offering_seed.sql')`);

    for (let run = 0; run < 2; run++) {
      await down();
      expect(await state()).toEqual(after058);
      expect(await journal()).toEqual([{ migration_name: '042_co1_access_request_fulfilment_seed.sql' },
        { migration_name: '058_internal_it_planned_services_seed.sql' }]);
    }
    await up();
    // The re-created offering is a new row: same content, fresh timestamps.
    const stamps = <T extends object>(rows: T[]) => rows.map(({ created_at, updated_at, ...rest }: any) => rest);
    const [reServices, reOfferings, reDependencies] = await state();
    expect([reServices, stamps(reOfferings as object[]), reDependencies])
      .toEqual([applied[0], stamps(applied[1] as object[]), applied[2]]);
  }, 30000);

  it('rollback leaves a different offering of the same service alone', async () => {
    await up();
    await exec(`INSERT INTO service_offerings (offering_id, service_id, organization_id, name)
      VALUES ('so-test-extra', '${CO1}', '${INTERNAL}', 'Extra')`);
    await down();
    expect((await offerings()).map((row) => (row as { offering_id: string }).offering_id).sort())
      .toEqual([ANSWERS_OFFERING, TRIAGE_OFFERING, 'so-test-extra'].sort());
  }, 30000);
});
