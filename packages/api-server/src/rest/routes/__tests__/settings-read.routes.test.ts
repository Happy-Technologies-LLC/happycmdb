// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-4196: the settings reads return what the caller saved, and nothing else. The real settingsRoutes behind the real
 * AuthMiddleware (JWT), the real PostgresClient and EncryptionService, on PGlite with migration 006 run verbatim.
 */
import { fork } from 'child_process';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import express from 'express';
import request from 'supertest';

Object.assign(process.env, {
  JWT_SECRET: randomBytes(32).toString('hex'), CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  NEO4J_URI: 'bolt://127.0.0.1:1', NEO4J_USERNAME: 'unused', NEO4J_PASSWORD: 'unused',
  POSTGRES_HOST: '127.0.0.1', POSTGRES_DB: 'unused', POSTGRES_USER: 'unused', POSTGRES_PASSWORD: 'unused',
  REDIS_HOST: '127.0.0.1', KAFKA_CLIENT_ID: 'unused', KAFKA_GROUP_ID: 'unused',
});

const host = fork(join(__dirname, 'fixtures/pglite-host.cjs'), [], { serialization: 'advanced' });
let serial = 0;
const pending = new Map<number, PromiseWithResolvers<{ rows: Record<string, any>[]; rowCount: number }>>();
host.on('message', ({ id, rows, rowCount, error, code }: { id: number; rows: Record<string, any>[]; rowCount?: number;
  error?: string; code?: string }) => {
  const call = pending.get(id)!;
  pending.delete(id);
  if (error) call.reject(Object.assign(new Error(error), { code }));
  else call.resolve({ rows, rowCount: rowCount || rows.length });
});
function mockSql(text: string, params: unknown[] = [], op: 'query' | 'exec' = 'query') {
  const id = serial++;
  const call = Promise.withResolvers<{ rows: Record<string, any>[]; rowCount: number }>();
  pending.set(id, call);
  host.send({ id, op, sql: text, params });
  return call.promise;
}
jest.mock('pg', () => {
  const actual = jest.requireActual('pg');
  class Pool {
    options = {};
    on() { return this; }
    query(text: string, params?: unknown[]) { return mockSql(text, params); }
    async connect() { return { query: (text: string, params?: unknown[]) => mockSql(text, params), release: () => undefined }; }
    async end() { return undefined; }
  }
  return { ...actual, Pool, default: { ...actual, Pool } };
});
// The real @cmdb/database opens the BullMQ Redis connection at import; nothing here queues jobs.
jest.mock('@cmdb/database/bullmq/queue-manager', () => ({}));
// Alice is a viewer: the reads need no `write` permission.
const USERS: Record<string, { _id: string; _username: string; _role: 'viewer' | 'operator'; _enabled: boolean }> = {
  alice: { _id: 'user-alice', _username: 'alice', _role: 'viewer', _enabled: true },
  bob: { _id: 'user-bob', _username: 'bob', _role: 'operator', _enabled: true },
};
jest.mock('../../../auth/neo4j-auth.repository', () => ({
  Neo4jAuthRepository: jest.fn(() => ({
    findUserById: async (id: string) => Object.values(USERS).find(user => user._id === id) ?? null,
    findApiKeyByKey: async () => null,
  })),
}));
// bcrypt's native binding is only used for password hashing/login, which token verification never calls.
jest.mock('bcrypt', () => ({}));

import { loadConfig } from '@cmdb/common';
import { JWTService } from '../../../auth/jwt.service';
import { getAuthMiddleware } from '../../../auth/auth-bootstrap';
import { settingsRoutes } from '../settings.routes';

const app = express();
app.use(express.json());
app.use('/api/v1', getAuthMiddleware().authenticate());
app.use('/api/v1/settings', settingsRoutes);
const jwt = new JWTService(loadConfig().auth.jwt);
const bearer = (name: 'alice' | 'bob') => {
  const user = USERS[name]!;
  return { authorization: `Bearer ${jwt.generateAccessToken(
    user._id, user._username, user._role, undefined, 0, Math.floor(Date.now() / 1000))}` };
};
const read = (name: 'alice' | 'bob', path = '') => request(app).get(`/api/v1/settings${path}`).set(bearer(name));
const save = (name: 'alice' | 'bob', path: string, body: object) =>
  request(app).put(`/api/v1/settings${path}`).set(bearer(name)).send(body).expect(200);
const stored = async (provider: string) => (await mockSql(
  'SELECT config, encrypted_credentials FROM discovery_provider_settings WHERE user_id = $1 AND provider = $2',
  ['user-alice', provider],
)).rows[0]!;

beforeAll(async () => {
  await mockSql(readFileSync(
    join(__dirname, '../../../../../database/src/postgres/migrations/006_application_settings.sql'), 'utf8'), [], 'exec');
});
beforeEach(async () => {
  await mockSql('DELETE FROM user_settings');
  await mockSql('DELETE FROM discovery_provider_settings');
});
afterAll(() => { host.kill(); });

describe('settings reads', () => {
  it('answer empty, not an error, when nothing is stored', async () => {
    expect((await read('alice').expect(200)).body).toEqual({ success: true, data: {} });
    expect((await read('alice', '/discovery/aws').expect(200)).body)
      .toEqual({ success: true, data: { provider: 'aws', config: {}, has_credentials: false } });
  });

  it('need authentication', async () => {
    await request(app).get('/api/v1/settings').expect(401);
    await request(app).get('/api/v1/settings/discovery/aws').expect(401);
  });

  it('refuse an unknown provider', async () => {
    const res = await read('alice', '/discovery/openstack').expect(400);
    expect(res.body.success).toBe(false);
  });

  it('return the general settings the caller saved, never another user\'s', async () => {
    const general = { language: 'en', defaultPage: '/jobs', timezone: 'Europe/Paris', dateFormat: 'YYYY-MM-DD' };
    await save('alice', '', general);

    expect((await read('alice').expect(200)).body.data).toEqual(general);
    expect((await read('bob').expect(200)).body.data).toEqual({});

    await save('bob', '', { language: 'en', defaultPage: '/cis' });
    expect((await read('bob').expect(200)).body.data).toEqual({ language: 'en', defaultPage: '/cis' });
    expect((await read('alice').expect(200)).body.data).toEqual(general);
  });

  it('return the caller\'s own non-secret fields and never a secret or its ciphertext', async () => {
    await save('alice', '/discovery/azure', {
      credentials: { subscriptionId: 'sub-a', tenantId: 'ten-a', clientId: 'cli-a', clientSecret: 'fake-secret-alice' },
    });
    const { encrypted_credentials: ciphertext } = await stored('azure');

    const res = await read('alice', '/discovery/azure').expect(200);
    expect(res.body.data).toEqual({
      provider: 'azure', has_credentials: true,
      config: { subscriptionId: 'sub-a', tenantId: 'ten-a', clientId: 'cli-a' },
    });
    expect(res.text).not.toContain('fake-secret-alice');
    expect(ciphertext).toBeTruthy();
    expect(res.text).not.toContain(ciphertext);
    expect((await read('alice', '/discovery/gcp').expect(200)).body.data)
      .toEqual({ provider: 'gcp', config: {}, has_credentials: false });
    expect((await read('bob', '/discovery/azure').expect(200)).body.data)
      .toEqual({ provider: 'azure', config: {}, has_credentials: false });
  });

  it('leave out stored keys that are not non-secret fields of the provider', async () => {
    await mockSql('INSERT INTO discovery_provider_settings (user_id, provider, config) VALUES ($1, $2, $3::jsonb)', [
      'user-alice', 'aws', JSON.stringify({ region: 'eu-west-3', secretAccessKey: 'fake-leak', projectId: 'other' }),
    ]);

    expect((await read('alice', '/discovery/aws').expect(200)).body.data)
      .toEqual({ provider: 'aws', config: { region: 'eu-west-3' }, has_credentials: false });
  });
});

describe('a partial provider save', () => {
  it('without a secret keeps the other fields and the stored secret', async () => {
    await save('alice', '/discovery/azure', {
      credentials: { subscriptionId: 'sub-a', tenantId: 'ten-a', clientSecret: 'fake-secret-alice' },
    });
    const before = await stored('azure');

    await save('alice', '/discovery/azure', { credentials: { tenantId: 'ten-b' } });

    expect(await stored('azure')).toEqual({
      config: { subscriptionId: 'sub-a', tenantId: 'ten-b' },
      encrypted_credentials: before['encrypted_credentials'],
    });
  });

  it('with only a secret keeps every non-secret field', async () => {
    await save('alice', '/discovery/aws', { credentials: { region: 'eu-west-3' } });

    await save('alice', '/discovery/aws', { credentials: { secretAccessKey: 'fake-secret-aws' } });

    expect((await read('alice', '/discovery/aws').expect(200)).body.data)
      .toEqual({ provider: 'aws', config: { region: 'eu-west-3' }, has_credentials: true });
  });

  it('of only the region keeps the stored secret', async () => {
    await save('alice', '/discovery/aws', { credentials: { region: 'eu-west-3', accessKeyId: 'fake-key-id' } });
    const before = await stored('aws');

    await save('alice', '/discovery/aws', { credentials: { region: 'us-east-2' } });

    expect(await stored('aws')).toEqual({
      config: { region: 'us-east-2' }, encrypted_credentials: before['encrypted_credentials'],
    });
  });
});
