// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-3525: SecretRefResolver on embedded PostgreSQL (PGlite) with the real migration 060 and the real
// VaultKvV2Adapter against a local Vault-shaped http server that records every request. The Vault dev container tests
// are in secret-ref-resolver.container.test.ts.
import { fork } from 'child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { inspect } from 'util';
import type { Pool } from 'pg';

process.env['CREDENTIAL_ENCRYPTION_KEY'] = randomBytes(32).toString('hex');
import { logger, getEncryptionService, VaultKvV2Adapter } from '@cmdb/common';
import { CredentialCRUDService } from '../crud.service';
import { VaultBindingService } from '../vault-binding.service';
import { SecretRefResolver } from '../secret-ref-resolver.service';

const host = fork(join(__dirname, '../../../../../api-server/src/rest/routes/__tests__/fixtures/pglite-host.cjs'), [], { serialization: 'advanced' });
let serial = 0;
const pending = new Map<number, { resolve: (rows: Record<string, unknown>[]) => void; reject: (err: Error) => void }>();
host.on('message', ({ id, rows, error, code }: { id: number; rows: Record<string, unknown>[]; error?: string; code?: string }) => {
  const p = pending.get(id)!;
  pending.delete(id);
  if (error) p.reject(Object.assign(new Error(error), { code }));
  else p.resolve(rows);
});
const sql = (text: string, params: unknown[] = [], op: 'query' | 'exec' = 'query') => new Promise<Record<string, unknown>[]>((resolve, reject) => {
  const id = serial++;
  pending.set(id, { resolve, reject });
  host.send({ id, op, sql: text, params });
});
const pool = {
  query: async (text: string, params?: unknown[]) => ({ rows: await sql(text, params) }),
  connect: async () => ({ query: async (text: string, params?: unknown[]) => ({ rows: await sql(text, params) }), release: () => undefined }),
} as unknown as Pool;

const [A, B, NOBINDING] = [randomUUID(), randomUUID(), randomUUID()];
const PW = 'test-vault-password-9d41';
const KEY = 'fake-private-key-body-5b2e';
const SECRET_ID = 'test-secret-id-for-a';
const PATH = `tenants/${A}/discovery/linux-ro`;
const ctx = { collector: 'collector-1', target: 'host-1.example.test' };

// A Vault look-alike that serves two secrets under tenant A and records every request.
let server: http.Server;
let origin: string;
let requests: string[] = [];
beforeAll(async () => {
  server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    req.resume();
    req.on('end', () => {
      const send = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.url === '/v1/auth/approle/login') return send(200, { auth: { client_token: 'fake-token-0001' } });
      if (req.url === '/v1/auth/token/revoke-self') return send(204, {});
      if (req.url === `/v1/secret/data/${PATH}`) return send(200, { data: { data: { password: PW, private_key: KEY } } });
      return send(404, { errors: [] });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const baseline = readFileSync(join(__dirname, '../../migrations/001_complete_schema.sql'), 'utf8');
  await sql(`${baseline.match(/CREATE TABLE IF NOT EXISTS credentials \([\s\S]*?\n\);/)![0]}
ALTER TABLE credentials ADD COLUMN organization_id UUID;`, [], 'exec');
  await sql(readFileSync(join(__dirname, '../../migrations/060_credential_vault_bindings.sql'), 'utf8'), [], 'exec');
  const bindings = new VaultBindingService(pool);
  await bindings.upsert(A, { address: origin, kvMount: 'secret', roleId: 'test-role-id-a', secretId: SECRET_ID, pathPrefix: `tenants/${A}` }, 'admin-a');
  await bindings.upsert(B, { address: origin, kvMount: 'secret', roleId: 'test-role-id-b', secretId: 'test-secret-id-for-b', pathPrefix: `tenants/${B}` }, 'admin-b');
}, 60000);
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  host.kill();
}, 30000);
beforeEach(() => { requests = []; });

const crud = new CredentialCRUDService(pool);
const resolver = new SecretRefResolver(pool, new VaultKvV2Adapter({ timeoutMs: 2000 }));
const reference = (path = PATH, field = 'password') => ({ provider: 'vault', path, field });
const createRef = async (org: string, protocol: 'ssh_password' | 'ssh_key', path = PATH, field = protocol === 'ssh_key' ? 'private_key' : 'password', extra: Record<string, unknown> = {}) =>
  (await crud.create({ name: `ref-${randomUUID()}`, protocol, scope: 'ssh', credentials: { username: 'svc', ...extra, secret_ref: reference(path, field) } }, 'owner', org, false)).id;
/** Inserts a row as if written around the API: an encrypted envelope of any object. */
const insertRaw = async (org: string, protocol: string, credentials: unknown) => {
  const id = randomUUID();
  await sql(`INSERT INTO credentials (id, name, protocol, scope, credentials, created_by, organization_id) VALUES ($1, $2, $3, 'ssh', $4, 'owner', $5)`,
    [id, `raw-${id}`, protocol, JSON.stringify(getEncryptionService().encrypt(JSON.stringify(credentials))), org]);
  return id;
};
const events = (org: string) => sql('SELECT * FROM credential_secret_ref_events WHERE organization_id = $1 ORDER BY at, id', [org]);
const lastEvent = async (org: string) => (await events(org)).at(-1) as Record<string, unknown>;
const UNRESOLVED = { ok: false, code: 'credential_unresolved' };
const resolve = (credentialId: string, organizationId = A) => resolver.resolve({ credentialId, organizationId, ...ctx });

it('resolves an ssh_password and an ssh_key reference from Vault and returns the value only after the resolved audit row exists', async () => {
  const pw = await createRef(A, 'ssh_password', PATH, 'password', { port: 2222 });
  expect(await resolve(pw)).toEqual({ ok: true, protocol: 'ssh_password', credentials: { username: 'svc', port: 2222, password: PW } });
  expect(await lastEvent(A)).toMatchObject({ credential_id: pw, provider: 'vault', path: PATH, field: 'password', collector: ctx.collector, target: ctx.target, outcome: 'resolved', reason_code: null });
  const key = await createRef(A, 'ssh_key');
  expect(await resolve(key)).toEqual({ ok: true, protocol: 'ssh_key', credentials: { username: 'svc', private_key: KEY } });
  expect(requests.filter((r) => r.includes('/login'))).toHaveLength(2); // one login per resolve, nothing cached
  expect(requests.filter((r) => r.includes('revoke-self'))).toHaveLength(2);
}, 30000);

it("another organization's credential id is credential_unresolved, audited as no_credential, with no Vault request", async () => {
  const foreign = await createRef(B, 'ssh_password', `tenants/${B}/x`);
  expect(await resolve(foreign, A)).toEqual(UNRESOLVED);
  expect(await lastEvent(A)).toMatchObject({ credential_id: foreign, outcome: 'unresolved', reason_code: 'no_credential', provider: null, path: null, field: null });
  expect(await resolve(randomUUID(), A)).toEqual(UNRESOLVED);
  expect(requests).toEqual([]);
}, 30000);

it('an ordinary stored-value credential is not_secret_ref and its value is never returned; invalid input leaves no audit row', async () => {
  const stored = (await crud.create({ name: `plain-${randomUUID()}`, protocol: 'ssh_password', scope: 'ssh', credentials: { username: 'svc', password: 'test-stored-password-1' } }, 'owner', A, false)).id;
  const result = await resolve(stored);
  expect(result).toEqual(UNRESOLVED);
  expect(JSON.stringify(result)).not.toContain('test-stored-password-1');
  expect(await lastEvent(A)).toMatchObject({ credential_id: stored, reason_code: 'not_secret_ref' });
  const before = (await events(A)).length;
  for (const bad of [{ credentialId: 'nope', organizationId: A, ...ctx }, { credentialId: stored, organizationId: 'nope', ...ctx }, { credentialId: stored, organizationId: A, collector: '', target: 'x' },
    { credentialId: stored, organizationId: A, collector: 'c', target: 'a\nb' }, { credentialId: stored, organizationId: A, collector: 'c', target: 'x'.repeat(257) }]) {
    expect(await resolver.resolve(bad)).toEqual(UNRESOLVED);
  }
  expect((await events(A)).length).toBe(before);
  expect(requests).toEqual([]);
}, 30000);

it('an organization without a binding is no_binding; an unusable binding is binding_unusable; neither calls Vault', async () => {
  const id = await createRef(NOBINDING, 'ssh_password', `tenants/${NOBINDING}/x`);
  expect(await resolve(id, NOBINDING)).toEqual(UNRESOLVED);
  expect(await lastEvent(NOBINDING)).toMatchObject({ reason_code: 'no_binding', path: `tenants/${NOBINDING}/x` });
  await sql(`INSERT INTO credential_vault_bindings (organization_id, address, kv_mount, role_id, secret_id_enc, path_prefix, created_by)
    VALUES ($1, 'https://vault.example.test', 'secret', 'test-role-id-x', $2, 'tenants/x', 'admin')`, [NOBINDING, JSON.stringify({ iv: 'a', encryptedData: 'b', authTag: 'c' })]);
  expect(await resolve(id, NOBINDING)).toEqual(UNRESOLVED);
  expect(await lastEvent(NOBINDING)).toMatchObject({ reason_code: 'binding_unusable' });
  expect(requests).toEqual([]);
}, 30000);

it("a reference outside the organization's path prefix is path_outside_prefix before any network call", async () => {
  for (const path of [`tenants/${B}/x`, `tenants/${A}/../${B}/x`, `tenants/${A}evil/x`, `tenants/${A.slice(0, -1)}/x`, `other/${A}/x`]) {
    // `..` cannot be stored through the API: insert the row as an encrypted envelope to prove the resolve-time check too.
    const id = await insertRaw(A, 'ssh_password', { username: 'svc', secret_ref: reference(path) });
    expect([path, await resolve(id)]).toEqual([path, UNRESOLVED]);
    expect([path, (await lastEvent(A))['reason_code']]).toEqual([path, path.includes('..') ? 'malformed_ref' : 'path_outside_prefix']);
  }
  expect(requests).toEqual([]);
  // The prefix itself and a path below it are inside.
  const inside = await createRef(A, 'ssh_password', PATH);
  expect((await resolve(inside))['ok']).toBe(true);
}, 30000);

it('a passphrase, password or private_key stored beside secret_ref is malformed_ref and makes no Vault request', async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['ssh_key', { username: 'svc', secret_ref: reference(PATH, 'private_key'), passphrase: 'test-passphrase-1' }],
    ['ssh_password', { username: 'svc', secret_ref: reference(), password: 'test-password-1' }],
    ['ssh_key', { username: 'svc', secret_ref: reference(PATH, 'private_key'), private_key: 'fake-key-1' }],
    ['ssh_password', { username: 'svc', secret_ref: { ...reference(), provider: 'aws' } }],
  ];
  for (const [protocol, credentials] of cases) {
    const id = await insertRaw(A, protocol, credentials);
    const result = await resolve(id);
    expect(result).toEqual(UNRESOLVED);
    expect(JSON.stringify(result)).not.toMatch(/test-passphrase-1|test-password-1|fake-key-1|test-vault-password/);
    expect(await lastEvent(A)).toMatchObject({ credential_id: id, outcome: 'unresolved', reason_code: 'malformed_ref', provider: null, path: null, field: null });
  }
  expect(requests).toEqual([]);
}, 30000);

it('Vault failures are credential_unresolved with the adapter reason in the audit row only', async () => {
  const missing = await createRef(A, 'ssh_password', `tenants/${A}/missing`);
  expect(await resolve(missing)).toEqual(UNRESOLVED);
  expect(await lastEvent(A)).toMatchObject({ reason_code: 'vault_not_found', path: `tenants/${A}/missing`, outcome: 'unresolved' });
  const noField = await createRef(A, 'ssh_password', PATH, 'nope');
  expect(await resolve(noField)).toEqual(UNRESOLVED);
  expect(await lastEvent(A)).toMatchObject({ reason_code: 'vault_field_missing' });
  const down = new SecretRefResolver(pool, new VaultKvV2Adapter({ timeoutMs: 500 }));
  await sql('UPDATE credential_vault_bindings SET address = $2 WHERE organization_id = $1', [B, 'http://127.0.0.1:1']);
  expect(await down.resolve({ credentialId: await createRef(B, 'ssh_password', `tenants/${B}/x`), organizationId: B, ...ctx })).toEqual(UNRESOLVED);
  expect(await lastEvent(B)).toMatchObject({ reason_code: 'vault_unreachable' });
}, 30000);

it('audit rows hold the reference, collector, target, outcome and reason only; the table contains no value, secret_id or token', async () => {
  const rows = [...await events(A), ...await events(B), ...await events(NOBINDING)];
  expect(rows.length).toBeGreaterThan(8);
  for (const row of rows) {
    expect(Object.keys(row).sort()).toEqual(['at', 'collector', 'credential_id', 'field', 'id', 'organization_id', 'outcome', 'path', 'provider', 'reason_code', 'target']);
    expect(row['outcome'] === 'resolved' ? row['reason_code'] : typeof row['reason_code']).toBe(row['outcome'] === 'resolved' ? null : 'string');
  }
  const dump = JSON.stringify(await sql('SELECT * FROM credential_secret_ref_events'));
  for (const leak of [PW, KEY, SECRET_ID, 'test-secret-id-for-b', 'fake-token-0001', 'test-passphrase-1', 'test-password-1', 'test-role-id-a']) expect(dump).not.toContain(leak);
}, 30000);

it('logs fixed codes only: no value, secret_id, role_id, address or path', async () => {
  const spies = (['error', 'warn', 'info', 'debug'] as const).map((level) => jest.spyOn(logger, level));
  const ok = await createRef(A, 'ssh_password');
  await resolve(ok);
  await resolve(await createRef(A, 'ssh_password', `tenants/${A}/missing`));
  await resolve(await insertRaw(A, 'ssh_key', { username: 'svc', secret_ref: reference(PATH, 'private_key'), passphrase: 'test-passphrase-1' }));
  const logged = inspect(spies.map((spy) => spy.mock.calls), { depth: 10 });
  for (const leak of [PW, SECRET_ID, 'test-role-id-a', origin, PATH, 'test-passphrase-1', 'fake-token-0001']) expect(logged).not.toContain(leak);
}, 30000);

it('a failed audit write discards the value: credential_unresolved and nothing of the value is returned', async () => {
  const id = await createRef(A, 'ssh_password');
  await sql('ALTER TABLE credential_secret_ref_events RENAME TO credential_secret_ref_events_away');
  try {
    const result = await resolve(id);
    expect(result).toEqual(UNRESOLVED);
    expect(JSON.stringify(result)).not.toContain(PW);
    expect(requests.some((r) => r.startsWith('GET /v1/secret/data/'))).toBe(true); // Vault read would have succeeded
  } finally {
    await sql('ALTER TABLE credential_secret_ref_events_away RENAME TO credential_secret_ref_events');
  }
  expect((await resolve(id))['ok']).toBe(true);
}, 30000);
