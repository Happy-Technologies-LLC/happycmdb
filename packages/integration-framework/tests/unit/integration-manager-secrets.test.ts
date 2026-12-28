// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-4188: the integration manager hands a connector the connection as it was saved, and decrypts it only for a
 * configuration it is about to run. The lookup runs as real SQL on PGlite.
 */

import { fork } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';

import { EncryptionService, resetEncryptionService, sealConnection } from '@cmdb/common';

import { getIntegrationManager } from '../../src/core/integration-manager';
import { getConnectorRegistry } from '../../src/registry/connector-registry';

const host = fork(join(__dirname, '../../../api-server/src/rest/routes/__tests__/fixtures/pglite-host.cjs'), [],
  { serialization: 'advanced' });
let nextId = 0;
const pending = new Map<number, { resolve: (rows: any[]) => void; reject: (error: Error) => void }>();
host.on('message', ({ id, rows, error }: { id: number; rows: any[]; error?: string }) => {
  const reply = pending.get(id)!;
  pending.delete(id);
  if (error === undefined) reply.resolve(rows);
  else reply.reject(new Error(error));
});
function send(op: 'exec' | 'query', sql: string, params: unknown[] = []): Promise<any[]> {
  const id = nextId++;
  const { promise, resolve, reject } = Promise.withResolvers<any[]>();
  pending.set(id, { resolve, reject });
  host.send({ id, op, sql, params });
  return promise;
}

// Only the configuration lookup runs as SQL; the run bookkeeping statements are not under test here.
jest.mock('@cmdb/database', () => ({
  getPostgresClient: () => ({
    query: async (sql: string, params: unknown[]) => ({
      rows: sql.startsWith('SELECT') ? await send('query', sql, params) : [{ id: 'test-run' }],
    }),
  }),
}));
jest.mock('@cmdb/event-processor', () => ({ getEventProducer: () => ({ emit: async () => undefined }), EventType: {} }));

const ORG = '10000000-0000-4000-8000-000000000001';
const FOREIGN = '10000000-0000-4000-8000-000000000002';
const OWNED = '20000000-0000-4000-8000-000000000001';
const DISABLED = '20000000-0000-4000-8000-000000000002';
const REFERENCED = '20000000-0000-4000-8000-000000000003';
const connection = { endpoint: 'https://fake-host.test', password: 'test-password', options: { token: 'test-token' } };

let previousKey: string | undefined;
beforeAll(async () => {
  previousKey = process.env['CREDENTIAL_ENCRYPTION_KEY'];
  process.env['CREDENTIAL_ENCRYPTION_KEY'] = 'test-connector-secrets-key-0123456789abcdef';
  resetEncryptionService();
  const migrations = join(__dirname, '../../../database/src/postgres/migrations');
  const migration = (name: string) => readFileSync(join(migrations, name), 'utf8');
  const ddl = ['installed_connectors', 'connector_configurations', 'connector_run_history'].map(table =>
    migration('001_complete_schema.sql').match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`))![0]);
  await send('exec', `CREATE TABLE credentials (id UUID PRIMARY KEY); ${ddl.join('\n')}
    CREATE UNIQUE INDEX idx_connector_configs_name ON connector_configurations(name);`);
  for (const name of ['018_connector_organization_scope.sql', '022_connector_jsonb_merge.sql',
    '023_connector_json_result_budget.sql', '064_connector_connection_secrets.sql']) {
    await send('exec', migration(name));
  }
  await send('query', `INSERT INTO installed_connectors (connector_type, category, name, installed_version, install_path, metadata)
    VALUES ('test', 'connector', 'Test', '1.0', '/unused', '{}')`);
  await send('query', 'INSERT INTO credentials (id) VALUES ($1)', [REFERENCED]);
  const sealed = sealConnection(connection, { endpoint: { type: 'string' } });
  for (const [id, enabled, credential] of [[OWNED, true, null], [DISABLED, false, null], [REFERENCED, true, REFERENCED]]) {
    await send('query', `INSERT INTO connector_configurations (id, name, connector_type, organization_id, enabled,
        credential_id, connection, connection_secrets, connection_secrets_bytes, connection_secrets_nodes)
      VALUES ($1, $9, 'test', $2, $3, $4, $5::jsonb, $6, $7, $8)`,
      [id, ORG, enabled, credential, JSON.stringify(sealed.connection), sealed.secrets, sealed.secretsBytes, sealed.secretsNodes, `config-${id}`]);
  }
}, 30000);
afterAll(() => {
  if (previousKey === undefined) delete process.env['CREDENTIAL_ENCRYPTION_KEY'];
  else process.env['CREDENTIAL_ENCRYPTION_KEY'] = previousKey;
  resetEncryptionService();
  host.kill();
});

function connectors(): unknown[] {
  const received: unknown[] = [];
  jest.spyOn(getConnectorRegistry(), 'createConnector').mockImplementation(config => {
    received.push(config.connection);
    return {
      testConnection: async () => ({ success: true }),
      run: async () => ({ recordsExtracted: 0, recordsTransformed: 0, recordsFailed: 0 }),
      cleanup: async () => undefined,
    } as never;
  });
  return received;
}

it('gives the connector test the connection as it was saved', async () => {
  const received = connectors();
  await expect(getIntegrationManager().testConnector(OWNED, ORG)).resolves.toEqual({ success: true });
  expect(received).toEqual([connection]);
});

it('gives the connector run the connection as it was saved', async () => {
  const received = connectors();
  await expect(getIntegrationManager().runConnector(OWNED, ORG)).resolves.toMatchObject({ status: 'completed' });
  expect(received).toEqual([connection]);
});

it('answers a ca_bundle the connector cannot use as a failed test', async () => {
  jest.spyOn(getConnectorRegistry(), 'createConnector').mockImplementation(() => {
    throw new Error('test: ca_bundle file could not be read');
  });
  await expect(getIntegrationManager().testConnector(OWNED, ORG)).resolves.toEqual({ success: false });
});

it('refuses a foreign or disabled configuration and a credential reference before any decryption', async () => {
  const received = connectors();
  const decrypt = jest.spyOn(EncryptionService.prototype, 'decrypt');
  const decryptCredential = jest.spyOn(EncryptionService.prototype, 'decryptCredential');
  const refused = [
    [OWNED, FOREIGN, 'CONNECTOR_NOT_FOUND'],
    [OWNED, null, 'CONNECTOR_NOT_FOUND'],
    [DISABLED, ORG, 'CONNECTOR_NOT_FOUND'],
    [REFERENCED, ORG, 'CONNECTOR_CREDENTIAL_UNAVAILABLE'],
  ] as const;
  for (const [id, organization, code] of refused) {
    await expect(getIntegrationManager().testConnector(id, organization)).rejects.toThrow(code);
    await expect(getIntegrationManager().runConnector(id, organization)).rejects.toThrow(code);
  }
  expect(decrypt).not.toHaveBeenCalled();
  expect(decryptCredential).not.toHaveBeenCalled();
  expect(received).toEqual([]);
});
