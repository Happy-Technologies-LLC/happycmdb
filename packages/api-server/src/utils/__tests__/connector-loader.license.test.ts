// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-3966: the registry stores the license a connector.json declares, or NULL. The real loader reads real files
// and writes to the 001 tables on PGlite.
import { fork } from 'child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getPostgresClient } from '@cmdb/database';
import { ConnectorLoader } from '../connector-loader';

jest.mock('@cmdb/database', () => ({ getPostgresClient: jest.fn() }));
jest.mock('@cmdb/common', () => ({ logger: {
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
} }));

const host = fork(join(__dirname, '../../rest/routes/__tests__/fixtures/pglite-host.cjs'), [], { serialization: 'advanced' });
let serial = 0;
const pending = new Map<number, { resolve: (rows: unknown[]) => void; reject: (error: Error) => void }>();
host.on('message', ({ id, rows, error }: { id: number; rows: unknown[]; error?: string }) => {
  const reply = pending.get(id)!;
  pending.delete(id);
  if (error) reply.reject(new Error(error));
  else reply.resolve(rows);
});
function sql(text: string, params: unknown[] = [], mode: 'query' | 'exec' = 'query'): Promise<unknown[]> {
  const id = serial++;
  const { promise, resolve, reject } = Promise.withResolvers<unknown[]>();
  pending.set(id, { resolve, reject });
  host.send({ id, op: mode, sql: text, params });
  return promise;
}

const BUILT_IN = join(__dirname, '../../../../connectors');
const licenses = () => sql('SELECT connector_type, license FROM connector_registry_cache ORDER BY connector_type');

beforeAll(async () => {
  const schema = readFileSync(join(__dirname, '../../../../database/src/postgres/migrations/001_complete_schema.sql'), 'utf8');
  for (const table of ['installed_connectors', 'connector_registry_cache']) {
    const ddl = schema.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`));
    if (!ddl) throw new Error(`Missing ${table} DDL`);
    await sql(ddl[0], [], 'exec');
  }
}, 30000);
afterAll(() => { host.kill(); });

beforeEach(async () => {
  (getPostgresClient as jest.Mock).mockReturnValue({
    pool: { query: async (text: string, params: unknown[]) => ({ rows: await sql(text, params) }) },
  });
  await sql('DELETE FROM connector_registry_cache; DELETE FROM installed_connectors;', [], 'exec');
});

it('registers every built-in connector as Apache-2.0', async () => {
  const connectors = readdirSync(BUILT_IN, { withFileTypes: true }).filter(entry => entry.isDirectory());
  expect(connectors.length).toBeGreaterThanOrEqual(43);

  await new ConnectorLoader(BUILT_IN).loadAllConnectors();

  const rows = await licenses() as Array<{ connector_type: string; license: string | null }>;
  expect(rows).toHaveLength(connectors.length);
  expect(rows.filter(row => row.license !== 'Apache-2.0')).toEqual([]);
}, 30000);

it('stores NULL for a connector that declares no license, keeps a declared one, and follows a later change', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cmdb-connector-license-'));
  const write = (type: string, license?: string) => {
    mkdirSync(join(root, type), { recursive: true });
    writeFileSync(join(root, type, 'connector.json'), JSON.stringify({
      id: type, type, name: type, version: '1.0.0', description: 'd', category: 'connector', license,
    }));
  };
  try {
    write('undeclared');
    write('bsd', 'BSD-3-Clause');
    await new ConnectorLoader(root).loadAllConnectors();
    expect(await licenses()).toEqual([
      { connector_type: 'bsd', license: 'BSD-3-Clause' },
      { connector_type: 'undeclared', license: null },
    ]);

    // A manifest that drops its declaration clears the stored one.
    write('bsd');
    await new ConnectorLoader(root).loadConnector('bsd');
    expect(await licenses()).toEqual([
      { connector_type: 'bsd', license: null },
      { connector_type: 'undeclared', license: null },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
