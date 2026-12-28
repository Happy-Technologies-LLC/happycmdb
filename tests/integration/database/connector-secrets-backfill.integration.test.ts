// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-4188 against real PostgreSQL (CI Testcontainers; every migration including 064 applied by the global setup): the
 * connector backfill and its rollback, concurrent connection patches through REST, GraphQL and the hub, and a backfill
 * running beside other writers. Each reads, merges, encrypts and writes one row and must not lose another's change.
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
const SCHEMA = { endpoint: { type: 'string' } };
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

  it('keeps every connection patch when REST, GraphQL and the hub update one configuration at once', async () => {
    const connection = { endpoint: 'https://fake-host.test', password: SECRET };
    const id = await insert('hap4188-concurrent', { endpoint: connection.endpoint },
      sealConnection({ password: SECRET }, SCHEMA));
    const hub = express();
    hub.use(express.json(), (req, _res, next) => { Object.assign(req, { user }); next(); });
    hub.use(connectorsRouter);

    const blocker = new Client(database());
    await blocker.connect();
    let writes: Array<Promise<unknown>> = [];
    const rest = { status: 200, body: undefined as unknown };
    try {
      // Hold the row so that all three writers are in flight before any of them can write.
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM connector_configurations WHERE id = $1 FOR UPDATE', [id]);
      const response = {
        status(code: number) { rest.status = code; return this; },
        json(body: unknown) { rest.body = body; return this; },
      };
      writes = [
        new ConnectorConfigCRUDController(getPostgresClient().pool).updateConfiguration(
          { params: { id }, body: { connection: { rest: 'test-rest' } }, user } as unknown as Request,
          response as unknown as Response),
        connectorResolvers.Mutation.updateConnectorConfiguration(
          undefined, { id, input: { connection: { graphql: 'test-graphql' } } }, { user } as never),
        request(hub).put('/hap4188-concurrent').send({ connection: { hub: 'test-hub' } }).then(result => result.status),
      ];
      await lockWaiters(writes.length);
      await blocker.query('COMMIT');
    } finally {
      await blocker.end();
    }

    const [, , hubStatus] = await Promise.all(writes);
    expect([rest.status, hubStatus]).toEqual([200, 200]);
    const [row] = await sql('SELECT connection, connection_secrets FROM connector_configurations WHERE id = $1', [id]);
    expect(openConnection(row!['connection'], row!['connection_secrets']))
      .toEqual({ ...connection, rest: 'test-rest', graphql: 'test-graphql', hub: 'test-hub' });
    expect(row!['connection']).toEqual({ endpoint: connection.endpoint });
  });

  it('backfill keeps changes made to a row while it converts it', async () => {
    await sql('DELETE FROM connector_configurations');
    const connection = { endpoint: 'https://fake-host.test', api_token: SECRET };
    const id = await insert('hap4188-busy', connection);
    const add = (key: string) => `UPDATE connector_configurations
      SET connection = connection || jsonb_build_object('${key}', 'test-${key}') WHERE id = $1`;

    const first = new Client(database());
    const second = new Client(database());
    await Promise.all([first.connect(), second.connect()]);
    let running: Array<Promise<unknown>> = [];
    try {
      // `first` holds an uncommitted change; the backfill and then `second` queue behind it.
      await first.query('BEGIN');
      await first.query(add('first'), [id]);
      const backfill = script('--backfill-connectors');
      await lockWaiters(1);
      running = [backfill, second.query(add('second'), [id])];
      await lockWaiters(2);
      await first.query('COMMIT');
      await Promise.all(running);
    } finally {
      await Promise.all([first.end(), second.end()]);
    }

    const [row] = await sql('SELECT connection, connection_secrets FROM connector_configurations WHERE id = $1', [id]);
    expect(openConnection(row!['connection'], row!['connection_secrets']))
      .toEqual({ ...connection, first: 'test-first', second: 'test-second' });
    expect(row!['connection']).not.toHaveProperty('api_token');
  });
});
