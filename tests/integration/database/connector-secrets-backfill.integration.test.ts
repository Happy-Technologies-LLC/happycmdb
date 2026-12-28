// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-4188 against real PostgreSQL (CI Testcontainers; every migration including 064 applied by the global setup): the
 * connector backfill and its rollback, and row rewrites through REST, GraphQL, the hub and the backfill while another
 * session changes the same row. Each reads, merges, encrypts and writes one row and must not lose another's change.
 */

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import express, { type Request, type Response } from 'express';
import { Client } from 'pg';
import request from 'supertest';

import { openConnection, sealConnection } from '@cmdb/common';
import { getPostgresClient } from '@cmdb/database';

import { connectorResolvers } from '../../../packages/api-server/src/graphql/resolvers/connector.resolvers';
import { ConnectorConfigCRUDController } from '../../../packages/api-server/src/rest/controllers/connector-config/crud.controller';
import { main } from '../../../packages/api-server/src/scripts/reencrypt-credentials-v2';
import { connectorsRouter } from '../../../packages/integration-hub/src/api/connectors.routes';
import { assertIsolatedIntegrationTarget } from '../../setup/isolated-integration-target';

assertIsolatedIntegrationTarget();

const TYPE = 'hap4188-integration';
const ORG = '10000000-0000-4000-8000-000000004188';
const SECRET = 'test-connector-secret-HAP4188';
// `patched`, `first` and `second` are the readable fields the concurrent writers add.
const SCHEMA = { endpoint: { type: 'string' }, patched: { type: 'string' }, first: { type: 'string' }, second: { type: 'string' } };
const user = { _userId: 'test-user', _username: 'test-user', _role: 'admin', _organizationId: ORG } as const;

const sql = (text: string, params: unknown[] = []) => getPostgresClient().query(text, params).then(result => result.rows);
const stored = () => sql(`SELECT name, connection, connection_secrets, connection_secrets_bytes, connection_secrets_nodes,
  xmin::text AS version FROM connector_configurations WHERE connector_type = $1 ORDER BY name`, [TYPE]);
const insert = (name: string, connection: unknown, sealed?: ReturnType<typeof sealConnection>) => sql(
  `INSERT INTO connector_configurations
     (name, connector_type, organization_id, connection, connection_secrets, connection_secrets_bytes, connection_secrets_nodes)
   VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7) RETURNING id`,
  [name, TYPE, ORG, JSON.stringify(connection), sealed?.secrets ?? null, sealed?.secretsBytes ?? 0, sealed?.secretsNodes ?? 0],
).then(rows => String(rows[0]!['id']));

const database = () => ({
  host: process.env['POSTGRES_HOST']!, port: Number(process.env['POSTGRES_PORT']), database: process.env['POSTGRES_DB']!,
  user: process.env['POSTGRES_USER']!, password: process.env['POSTGRES_PASSWORD']!,
});

async function script(mode: string): Promise<{ code: number; summary: unknown }> {
  const target = database();
  const out: string[] = [];
  const code = await main([mode], {
    CMDB_REENCRYPT_POSTGRES_HOST: target.host, CMDB_REENCRYPT_POSTGRES_PORT: String(target.port),
    CMDB_REENCRYPT_POSTGRES_DB: target.database, CMDB_REENCRYPT_POSTGRES_USER: target.user,
    CMDB_REENCRYPT_POSTGRES_PASSWORD: target.password,
    CREDENTIAL_ENCRYPTION_KEY: process.env['CREDENTIAL_ENCRYPTION_KEY'],
  }, { stdout: line => out.push(line), stderr: line => out.push(line) });
  return { code, summary: JSON.parse(out.join('\n')) };
}

beforeAll(async () => {
  // The script walks every configuration, so the table holds only this suite's rows.
  await sql('DELETE FROM connector_configurations');
  await sql(`INSERT INTO installed_connectors (connector_type, category, name, installed_version, install_path, metadata,
      configuration_schema)
    VALUES ($1, 'connector', 'HAP-4188', '1.0', '/unused', '{}', $2::jsonb)
    ON CONFLICT (connector_type) DO UPDATE SET configuration_schema = EXCLUDED.configuration_schema`,
    [TYPE, JSON.stringify(SCHEMA)]);
});

afterAll(async () => {
  await sql('DELETE FROM connector_configurations WHERE connector_type = $1', [TYPE]);
  await sql('DELETE FROM installed_connectors WHERE connector_type = $1', [TYPE]);
});

/** Resolves once `count` sessions of this database wait for a lock. */
async function lockWaiters(count: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (let waiting = 0; waiting < count;) {
    expect(Date.now()).toBeLessThan(deadline);
    await new Promise(resolve => setTimeout(resolve, 50));
    const [row] = await sql(`SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    waiting = Number(row!['waiting']);
  }
}

describe('connector connection secrets on PostgreSQL', () => {
  it('backfill encrypts stored secrets, a second run changes nothing and rollback restores them', async () => {
    expect(await script('--backfill-connectors')).toEqual({ code: 0,
      summary: { mode: 'backfill-connectors', scanned: 0, changed: 0, failed: 0, failures: [] } });

    const connections = [1, 2].map(n => ({ endpoint: `https://fake-host-${n}.test`, api_token: `${SECRET}-${n}` }));
    await insert('hap4188-backfill-1', connections[0]);
    await insert('hap4188-backfill-2', connections[1]);

    expect(await script('--backfill-connectors')).toEqual({ code: 0,
      summary: { mode: 'backfill-connectors', scanned: 2, changed: 2, failed: 0, failures: [] } });
    const sealed = await stored();
    for (const [index, row] of sealed.entries()) {
      expect(row['connection']).toEqual({ endpoint: connections[index]!.endpoint });
      expect(JSON.stringify(row)).not.toContain(SECRET);
      expect(openConnection(row['connection'], row['connection_secrets'])).toEqual(connections[index]);
    }

    expect(await script('--backfill-connectors')).toEqual({ code: 0,
      summary: { mode: 'backfill-connectors', scanned: 2, changed: 0, failed: 0, failures: [] } });
    expect(await stored()).toEqual(sealed);

    expect(await script('--rollback-connectors')).toEqual({ code: 0,
      summary: { mode: 'rollback-connectors', scanned: 2, changed: 2, failed: 0, failures: [] } });
    expect((await stored()).map(({ version: _version, name: _name, ...row }) => row))
      .toEqual(connections.map(connection => ({
        connection, connection_secrets: null, connection_secrets_bytes: 0, connection_secrets_nodes: 0,
      })));
  });

  it('keeps a change from another session while REST, GraphQL, the hub or the backfill rewrites the row', async () => {
    await sql('DELETE FROM connector_configurations');
    const connection = { endpoint: 'https://fake-host.test', api_token: SECRET };
    const patch = { patched: 'test-patched' };
    // A new field of a connection that holds a secret is saved only together with that secret.
    const sent = { ...patch, api_token: SECRET };
    const hub = express();
    hub.use(express.json(), (req, _res, next) => { Object.assign(req, { user }); next(); });
    hub.use(connectorsRouter);
    const rest = async (id: string) => {
      let status = 200;
      const response = { status(code: number) { status = code; return this; }, json() { return this; } };
      await new ConnectorConfigCRUDController(getPostgresClient().pool).updateConfiguration(
        { params: { id }, body: { connection: sent }, user } as unknown as Request, response as unknown as Response);
      expect(status).toBe(200);
    };
    const writers: Array<{ name: string; added: object; write: (id: string) => Promise<unknown> }> = [
      { name: 'hap4188-rest', added: patch, write: rest },
      { name: 'hap4188-graphql', added: patch, write: id => connectorResolvers.Mutation.updateConnectorConfiguration(
        undefined, { id, input: { connection: sent } }, { user } as never) },
      { name: 'hap4188-hub', added: patch,
        write: () => request(hub).put('/hap4188-hub').send({ connection: sent }).expect(200).then() },
      { name: 'hap4188-backfill', added: {}, write: () => script('--backfill-connectors') },
    ];
    const add = (key: string) => `UPDATE connector_configurations
      SET connection = connection || jsonb_build_object('${key}', 'test-${key}') WHERE id = $1`;

    for (const { name, added, write } of writers) {
      const id = await insert(name, connection);
      const first = new Client(database());
      const second = new Client(database());
      await Promise.all([first.connect(), second.connect()]);
      try {
        // `first` holds an uncommitted change; the writer and then `second` queue behind it, in that order.
        await first.query('BEGIN');
        await first.query(add('first'), [id]);
        const running = [write(id)];
        await lockWaiters(1);
        running.push(second.query(add('second'), [id]));
        await lockWaiters(2);
        await first.query('COMMIT');
        await Promise.all(running);
      } finally {
        await Promise.all([first.end(), second.end()]);
      }

      const [row] = await sql('SELECT connection, connection_secrets FROM connector_configurations WHERE id = $1', [id]);
      expect(openConnection(row!['connection'], row!['connection_secrets']))
        .toEqual({ ...connection, ...added, first: 'test-first', second: 'test-second' });
      expect(row!['connection']).not.toHaveProperty('api_token');
    }
  });
});
