// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
/**
 * 062_ai_pattern_license_apache (HAP-3966): forward migration and manual rollback on a disposable database inside the
 * integration server, over the patterns the shipped SQL files insert.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { getPostgresClient, PostgresClient } from '../../../src/postgres/client';

const MIGRATIONS = resolve(__dirname, '../../../src/postgres/migrations');
const AI_DISCOVERY = resolve(__dirname, '../../../../ai-discovery');
const read = (path: string) => readFileSync(path, 'utf8');
const migration = read(resolve(MIGRATIONS, '062_ai_pattern_license_apache.sql'));
const rollback = read(resolve(MIGRATIONS, 'rollback/062_ai_pattern_license_apache.down.sql'));
const admin = getPostgresClient();
const database = 'ai_pattern_license_062_probe';
let scratch: PostgresClient;

const licenses = async () => Object.fromEntries((await scratch.query(
  'SELECT pattern_id, license FROM ai_discovery_patterns ORDER BY pattern_id')).rows
  .map(row => [row.pattern_id as string, row.license as string | null]));
const insert = (patternId: string, author: string, license?: string) => scratch.query(
  `INSERT INTO ai_discovery_patterns (pattern_id, name, version, category, detection_code, discovery_code, author
    ${license ? ', license' : ''}) VALUES ($1, $1, '1.0.0', 'c', '{}', '{}', $2 ${license ? ', $3' : ''})`,
  license ? [patternId, author, license] : [patternId, author]);
const apply = () => scratch.query(`BEGIN;\n${migration}\nCOMMIT;`);
/** The shipped files on the tables of 003_z and 027: the industry library, then schema.sql's ON CONFLICT DO NOTHING insert. */
const loadShipped = async () => {
  await scratch.query(read(resolve(AI_DISCOVERY, 'patterns/industry-patterns.sql')));
  await scratch.query(read(resolve(AI_DISCOVERY, 'schema.sql')));
};

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test' || !process.env.POSTGRES_DB?.includes('test')) {
    throw new Error('062 probe requires a disposable integration database');
  }
  await admin.query(`DROP DATABASE IF EXISTS ${database}`);
  await admin.query(`CREATE DATABASE ${database}`);
  scratch = new PostgresClient({
    _host: process.env.POSTGRES_HOST || 'localhost',
    _port: Number(process.env.POSTGRES_PORT) || 5432,
    _database: database,
    _user: process.env.POSTGRES_USER || 'test',
    _password: process.env.POSTGRES_PASSWORD || 'testpassword',
  });
  await scratch.query(read(resolve(MIGRATIONS, '003_z_ai_discovery_schema.sql')));
  await scratch.query(read(resolve(MIGRATIONS, '027_ai_session_provenance.sql')));
  await scratch.query('CREATE SCHEMA cmdb; CREATE TABLE cmdb.schema_migrations (migration_name text PRIMARY KEY)');
});

afterAll(async () => {
  await scratch.close();
  await admin.query(`DROP DATABASE ${database}`);
  await admin.close();
});

beforeEach(async () => {
  await scratch.query("DELETE FROM ai_discovery_patterns; ALTER TABLE ai_discovery_patterns ALTER COLUMN license SET DEFAULT 'MIT'");
});

// Releases up to the 2026-06-19 rebrand (v3.0.0 among them) inserted the same patterns as 'configbuddy' and
// 'configbuddy-team', and nothing renames those authors on an upgraded database.
it.each(['happycmdb', 'configbuddy'])('relabels every shipped pattern of author %s that says MIT, and applies twice', async (author) => {
  await loadShipped();
  // What an install made before HAP-3966 holds: the same rows, labelled by the old column default.
  const { rowCount } = await scratch.query("UPDATE ai_discovery_patterns SET license = 'MIT', author = $1", [author]);
  expect(rowCount).toBeGreaterThanOrEqual(9);

  await apply();
  const after = await licenses();
  expect(Object.values(after)).toEqual(Array(rowCount).fill('Apache-2.0'));
  await apply();
  expect(await licenses()).toEqual(after);
});

it.each(['happycmdb-team', 'configbuddy-team'])('relabels the schema.sql copy of a pattern, inserted by author %s', async (author) => {
  await scratch.query(read(resolve(AI_DISCOVERY, 'schema.sql')));
  expect(await licenses()).toEqual({ 'spring-boot-actuator': 'Apache-2.0' }); // the insert names it, whatever the default
  await scratch.query("UPDATE ai_discovery_patterns SET license = 'MIT', author = $1", [author]);

  await apply();

  expect(await licenses()).toEqual({ 'spring-boot-actuator': 'Apache-2.0' });
});

it('leaves every other row alone and labels a new pattern without a license NULL', async () => {
  await insert('user-pattern', 'alice', 'MIT');
  await insert('user-default', 'happycmdb', 'MIT'); // not a shipped id
  await insert('redis-cache', 'alice', 'MIT'); // a user's pattern under a shipped id
  await insert('nodejs-express', 'happycmdb', 'BSD-3-Clause'); // shipped, relicensed by hand
  await insert('rabbitmq', 'happycmdb', 'MIT'); // an organization's own copy, below
  await scratch.query(
    "UPDATE ai_discovery_patterns SET organization_id = '6a1d2c3b-4e5f-4a6b-8c7d-0e1f2a3b4c5d' WHERE pattern_id = 'rabbitmq'");
  const before = await licenses();

  await apply();
  expect(await licenses()).toEqual(before);

  await insert('new-pattern', 'alice');
  expect((await licenses())['new-pattern']).toBeNull();
});

it('inserts the shipped patterns as Apache-2.0 on a fresh install', async () => {
  await apply();
  await loadShipped();

  const rows = Object.values(await licenses());
  expect(rows.length).toBeGreaterThanOrEqual(9);
  expect(rows.filter(license => license !== 'Apache-2.0')).toEqual([]);
});

it('rolls back to the MIT default, keeps the relabelled rows and clears the journal row', async () => {
  await scratch.query("INSERT INTO cmdb.schema_migrations VALUES ('062_ai_pattern_license_apache.sql'), ('061_other.sql')");
  await insert('redis-cache', 'happycmdb', 'MIT');
  await apply();

  await scratch.query(rollback);

  await insert('after-rollback', 'alice');
  expect(await licenses()).toEqual({ 'after-rollback': 'MIT', 'redis-cache': 'Apache-2.0' });
  expect((await scratch.query('SELECT migration_name FROM cmdb.schema_migrations')).rows)
    .toEqual([{ migration_name: '061_other.sql' }]);
  await apply(); // re-applies over the rolled-back state
  expect((await licenses())['redis-cache']).toBe('Apache-2.0');
});
