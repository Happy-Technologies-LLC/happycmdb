// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-1575 item 2: the `$hap1575guard$` block of deploy/build01-staging-app-login.sql refuses a cmdb_app that is a member of another
// role or owns ANY object (relation, function, type, schema ...: pg_shdepend records every kind), and passes a missing or clean one.
// The block is cut out of the real script and run on PGlite as the owner. That the script runs the guard BEFORE the ALTER ROLE ... LOGIN
// and inside one transaction (a refused run commits nothing) needs psql and a real server: deploy/test-staging-migrations.sh.
import { fork } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';

const host = fork(join(__dirname, '../../../../../api-server/src/rest/routes/__tests__/fixtures/pglite-host.cjs'), [],
  { serialization: 'advanced' });
let serial = 0;
const pending = new Map<number, { resolve: (rows: unknown[]) => void; reject: (error: Error) => void }>();
host.on('message', ({ id, rows, error }: { id: number; rows: unknown[]; error?: string }) => {
  const reply = pending.get(id)!;
  pending.delete(id);
  if (error) reply.reject(new Error(error));
  else reply.resolve(rows);
});
function exec(sql: string): Promise<unknown[]> {
  const id = serial++;
  const { promise, resolve, reject } = Promise.withResolvers<unknown[]>();
  pending.set(id, { resolve, reject });
  host.send({ id, op: /^\s*SELECT/i.test(sql) ? 'query' : 'exec', sql, params: [] });
  return promise;
}

const SCRIPT = readFileSync(join(__dirname, '../../../../../../deploy/build01-staging-app-login.sql'), 'utf8');
const TAG = '$hap1575guard$';
/**
 * The guard DO block, cut the way the PostgreSQL lexer cuts it: the dollar-quoted body ends at the FIRST tag after the opener (a
 * `--` comment included) and the statement ends with the `;` right after it. The script must hold the tag exactly twice.
 */
function guardBlock(script: string): string {
  const count = script.split(TAG).length - 1;
  if (count !== 2) throw new Error(`the script holds ${count} ${TAG} tags, not the two of the guard's opener and closer`);
  const open = script.indexOf(`DO ${TAG}`);
  if (open < 0) throw new Error(`deploy/build01-staging-app-login.sql has no ${TAG} DO block`);
  const close = script.indexOf(TAG, open + `DO ${TAG}`.length);
  if (script[close + TAG.length] !== ';') throw new Error(`the first ${TAG} after the opener is not followed by \`;\``);
  return script.slice(open, close + TAG.length + 1);
}
const guard = guardBlock(SCRIPT);

const runGuard = () => exec(guard);

afterEach(async () => {
  await exec(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cmdb_app') THEN
    EXECUTE 'REASSIGN OWNED BY cmdb_app TO CURRENT_USER'; EXECUTE 'DROP OWNED BY cmdb_app'; END IF; END $$`);
  await exec(`DROP TABLE IF EXISTS public.hap1575_owned_table; DROP FUNCTION IF EXISTS public.hap1575_owned_function();
    DROP TYPE IF EXISTS public.hap1575_owned_type; DROP SCHEMA IF EXISTS hap1575_owned_schema;
    DROP ROLE IF EXISTS cmdb_app; DROP ROLE IF EXISTS hap1575_other`);
});
afterAll(() => host.kill());

const OWNED = /app-login: cmdb_app owns an object; reassign it to the owner login first/;
const MEMBER = /app-login: cmdb_app is a member of another role; revoke that membership first/;

it('passes when cmdb_app does not exist yet (the script creates it after the guard)', async () => {
  await expect(runGuard()).resolves.toBeDefined();
}, 30000);

it.each(['LOGIN', 'NOLOGIN'])('passes a clean %s cmdb_app: no membership, owns nothing', async attribute => {
  await exec(`CREATE ROLE cmdb_app ${attribute} NOSUPERUSER`);
  await expect(runGuard()).resolves.toBeDefined();
}, 30000);

it('refuses a cmdb_app that is a member of another role', async () => {
  await exec(`CREATE ROLE hap1575_other; CREATE ROLE cmdb_app NOLOGIN; GRANT hap1575_other TO cmdb_app`);
  await expect(runGuard()).rejects.toThrow(MEMBER);
}, 30000);

const OWNERS: Record<string, string> = {
  table: `CREATE TABLE public.hap1575_owned_table (id int); ALTER TABLE public.hap1575_owned_table OWNER TO cmdb_app`,
  function: `CREATE FUNCTION public.hap1575_owned_function() RETURNS int LANGUAGE sql AS 'SELECT 1';
    ALTER FUNCTION public.hap1575_owned_function() OWNER TO cmdb_app`,
  type: `CREATE TYPE public.hap1575_owned_type AS ENUM ('a'); ALTER TYPE public.hap1575_owned_type OWNER TO cmdb_app`,
  schema: `CREATE SCHEMA hap1575_owned_schema AUTHORIZATION cmdb_app`,
};
it.each(Object.keys(OWNERS))('refuses a cmdb_app that owns a %s', async kind => {
  await exec(`CREATE ROLE cmdb_app NOLOGIN; ${OWNERS[kind]}`);
  await expect(runGuard()).rejects.toThrow(OWNED);
}, 30000);

it('passes again once the objects are reassigned to the owner login', async () => {
  await exec(`CREATE ROLE cmdb_app NOLOGIN; ${Object.values(OWNERS).join(';\n')}`);
  await expect(runGuard()).rejects.toThrow(OWNED);
  await exec('REASSIGN OWNED BY cmdb_app TO CURRENT_USER');
  await expect(runGuard()).resolves.toBeDefined();
}, 30000);
