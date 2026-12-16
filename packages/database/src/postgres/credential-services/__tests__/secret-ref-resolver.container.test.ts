// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-3525 acceptance: SecretRefResolver and VaultKvV2Adapter against a real HashiCorp Vault dev container (KV v2, AppRole),
// with PGlite for the credential, binding and audit tables. One container for the whole file. Never skipped: without a
// container runtime the suite fails (in CI `GITHUB_ACTIONS=true` as a plain failure; elsewhere as `Needs operator: docker`).
// Unit config: no fetch (Vault's admin API is driven through node:http), no mocks.
import { fork } from 'child_process';
import http from 'node:http';
import { randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { Pool } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';

process.env['CREDENTIAL_ENCRYPTION_KEY'] = randomBytes(32).toString('hex');
import { getEncryptionService, VaultKvV2Adapter, type VaultBindingForRead, type VaultReadResult } from '@cmdb/common';
import { CredentialCRUDService } from '../crud.service';
import { VaultBindingService } from '../vault-binding.service';
import { SecretRefResolver } from '../secret-ref-resolver.service';

jest.setTimeout(120000);

/** Pinned; Vault's dev mode mounts KV v2 at secret/ and takes VAULT_DEV_ROOT_TOKEN_ID. */
const VAULT_IMAGE = 'hashicorp/vault:1.18.5';
const ROOT_TOKEN = 'test-root-token-0000';
interface VaultHandle { address: string; stop: () => Promise<void> }

async function startVault(): Promise<VaultHandle> {
  let container: StartedTestContainer;
  try {
    container = await new GenericContainer(VAULT_IMAGE)
      .withEnvironment({ VAULT_DEV_ROOT_TOKEN_ID: ROOT_TOKEN, VAULT_DEV_LISTEN_ADDRESS: '0.0.0.0:8200' })
      .withExposedPorts(8200)
      .withAddedCapabilities('IPC_LOCK')
      .withWaitStrategy(Wait.forHttp('/v1/sys/health', 8200).forStatusCode(200))
      .withStartupTimeout(150000)
      .start();
  } catch (error) {
    const where = process.env['GITHUB_ACTIONS'] === 'true' ? 'the CI runner' : 'this host';
    throw new Error(`Needs operator: docker (cannot start ${VAULT_IMAGE} on ${where}: ${(error as Error).message})`);
  }
  return {
    address: `http://${container.getHost() === 'localhost' ? '127.0.0.1' : container.getHost()}:${container.getMappedPort(8200)}`,
    stop: async () => { await container.stop({ timeout: 10 }); },
  };
}

/** Vault's HTTP API as the operator (root token), over node:http. */
function api(address: string, method: string, path: string, body?: unknown, token = ROOT_TOKEN): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request(`${address}/v1/${path}`, { method, agent: false, headers: { 'X-Vault-Token': token, ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : {} }); });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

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

/** The real adapter with a call counter (a spy that delegates, not a replacement). */
class CountingAdapter {
  calls = 0;
  private readonly real = new VaultKvV2Adapter({ timeoutMs: 10000 });
  read(binding: VaultBindingForRead, path: string, field: string): Promise<VaultReadResult> {
    this.calls += 1;
    return this.real.read(binding, path, field);
  }
}

const [A, B] = [randomUUID(), randomUUID()];
const ctx = { collector: 'collector-1', target: 'host-1.example.test' };
const UNRESOLVED = { ok: false, code: 'credential_unresolved' };
const PW_V1 = 'test-vault-password-v1';
const PW_V2 = 'test-vault-password-v2';
const KEY_V1 = 'fake-private-key-v1';
const PATH_PW = `tenants/${A}/discovery/linux-ro`;
const PATH_KEY = `tenants/${A}/discovery/linux-key`;
let vault: VaultHandle;
let running = false;
let roleA: { roleId: string; secretId: string };
let roleB: { roleId: string; secretId: string };
const adapter = new CountingAdapter();
const resolver = new SecretRefResolver(pool, adapter);
const crud = new CredentialCRUDService(pool);
const bindings = new VaultBindingService(pool);

async function createRole(org: string): Promise<{ roleId: string; secretId: string }> {
  const name = `tenant-${org}`;
  expect((await api(vault.address, 'PUT', `sys/policies/acl/${name}`, { policy: `path "secret/data/tenants/${org}/*" { capabilities = ["read"] }` })).status).toBe(204);
  expect((await api(vault.address, 'POST', `auth/approle/role/${name}`, { token_policies: [name], token_ttl: '5m' })).status).toBe(204);
  const roleId = (await api(vault.address, 'GET', `auth/approle/role/${name}/role-id`)).json.data.role_id as string;
  const secretId = (await api(vault.address, 'POST', `auth/approle/role/${name}/secret-id`, {})).json.data.secret_id as string;
  return { roleId, secretId };
}
const writeSecret = (path: string, data: Record<string, string>) => api(vault.address, 'POST', `secret/data/${path}`, { data });
const reference = (path: string, field: string) => ({ provider: 'vault', path, field });
const createRef = async (org: string, protocol: 'ssh_password' | 'ssh_key', path: string, field: string) =>
  (await crud.create({ name: `ref-${randomUUID()}`, protocol, scope: 'ssh', credentials: { username: 'svc', secret_ref: reference(path, field) } }, 'owner', org, false)).id;
const lastEvent = async (org: string) => (await sql('SELECT * FROM credential_secret_ref_events WHERE organization_id = $1 ORDER BY at DESC, id LIMIT 1', [org]))[0];
const credentialRow = async (id: string) => (await sql('SELECT credentials::text AS c, updated_at FROM credentials WHERE id = $1', [id]))[0] as { c: string; updated_at: Date };
const resolve = (credentialId: string, organizationId = A) => resolver.resolve({ credentialId, organizationId, ...ctx });

beforeAll(async () => {
  vault = await startVault();
  running = true;
  expect((await api(vault.address, 'POST', 'sys/auth/approle', { type: 'approle' })).status).toBe(204);
  expect((await writeSecret(PATH_PW, { password: PW_V1 })).status).toBe(200);
  expect((await writeSecret(PATH_KEY, { private_key: KEY_V1 })).status).toBe(200);
  roleA = await createRole(A);
  roleB = await createRole(B);
  const baseline = readFileSync(join(__dirname, '../../migrations/001_complete_schema.sql'), 'utf8');
  await sql(`${baseline.match(/CREATE TABLE IF NOT EXISTS credentials \([\s\S]*?\n\);/)![0]}
ALTER TABLE credentials ADD COLUMN organization_id UUID;`, [], 'exec');
  await sql(readFileSync(join(__dirname, '../../migrations/060_credential_vault_bindings.sql'), 'utf8'), [], 'exec');
  await bindings.upsert(A, { address: vault.address, kvMount: 'secret', roleId: roleA.roleId, secretId: roleA.secretId, pathPrefix: `tenants/${A}` }, 'admin-a');
  await bindings.upsert(B, { address: vault.address, kvMount: 'secret', roleId: roleB.roleId, secretId: roleB.secretId, pathPrefix: `tenants/${B}` }, 'admin-b');
}, 180000);
afterAll(async () => {
  host.kill();
  if (running) await vault.stop();
}, 60000);

describe('resolve against a real Vault', () => {
  it('resolves an ssh_password reference to the Vault value and writes one resolved audit row without the value', async () => {
    const id = await createRef(A, 'ssh_password', PATH_PW, 'password');
    expect(await resolve(id)).toEqual({ ok: true, protocol: 'ssh_password', credentials: { username: 'svc', password: PW_V1 } });
    const event = await lastEvent(A);
    expect(event).toMatchObject({ credential_id: id, provider: 'vault', path: PATH_PW, field: 'password', outcome: 'resolved', reason_code: null, collector: ctx.collector, target: ctx.target });
    expect(JSON.stringify(await sql('SELECT * FROM credential_secret_ref_events'))).not.toMatch(/test-vault-password|fake-private-key|test-root-token/);
    expect((await credentialRow(id)).c).not.toContain(PW_V1); // the record holds the reference only
  });

  it('resolves an ssh_key reference to the private_key field', async () => {
    const id = await createRef(A, 'ssh_key', PATH_KEY, 'private_key');
    expect(await resolve(id)).toEqual({ ok: true, protocol: 'ssh_key', credentials: { username: 'svc', private_key: KEY_V1 } });
    expect(await lastEvent(A)).toMatchObject({ credential_id: id, outcome: 'resolved' });
  });
});

describe('rotation and fail closed against a real Vault', () => {
  it('after the secret is rotated in Vault the next resolve returns the new value with no HappyCMDB write', async () => {
    const id = await createRef(A, 'ssh_password', PATH_PW, 'password');
    const before = await credentialRow(id);
    expect((await resolve(id))).toMatchObject({ ok: true, credentials: { password: PW_V1 } });
    expect((await writeSecret(PATH_PW, { password: PW_V2 })).status).toBe(200);
    expect(await resolve(id)).toEqual({ ok: true, protocol: 'ssh_password', credentials: { username: 'svc', password: PW_V2 } });
    const after = await credentialRow(id);
    expect([after.c, new Date(after.updated_at).toISOString()]).toEqual([before.c, new Date(before.updated_at).toISOString()]);
  });

  it('an unknown path inside the prefix is vault_not_found', async () => {
    const id = await createRef(A, 'ssh_password', `tenants/${A}/discovery/absent`, 'password');
    expect(await resolve(id)).toEqual(UNRESOLVED);
    expect(await lastEvent(A)).toMatchObject({ credential_id: id, outcome: 'unresolved', reason_code: 'vault_not_found' });
  });

  it('a wrong secret_id is vault_auth_failed', async () => {
    const wrongOrg = randomUUID();
    await bindings.upsert(wrongOrg, { address: vault.address, kvMount: 'secret', roleId: roleA.roleId, secretId: 'test-wrong-secret-id', pathPrefix: `tenants/${A}` }, 'admin-w');
    const id = await createRef(wrongOrg, 'ssh_password', PATH_PW, 'password');
    expect(await resolve(id, wrongOrg)).toEqual(UNRESOLVED);
    expect(await lastEvent(wrongOrg)).toMatchObject({ reason_code: 'vault_auth_failed' });
  });

  it("organization B cannot resolve a reference into A's path: refused by the prefix without a Vault call, and by Vault's own policy if the prefix is widened", async () => {
    const id = await createRef(B, 'ssh_password', PATH_PW, 'password'); // B's reference points at A's secret
    const calls = adapter.calls;
    expect(await resolve(id, B)).toEqual(UNRESOLVED);
    expect(await lastEvent(B)).toMatchObject({ credential_id: id, reason_code: 'path_outside_prefix', path: PATH_PW });
    expect(adapter.calls).toBe(calls);
    // A misconfigured binding (prefix widened by direct SQL): Vault's per-tenant AppRole policy is the second wall.
    await sql('UPDATE credential_vault_bindings SET path_prefix = $2 WHERE organization_id = $1', [B, 'tenants']);
    const result = await resolve(id, B);
    expect(result).toEqual(UNRESOLVED);
    expect(JSON.stringify(result)).not.toMatch(/test-vault-password/);
    expect(adapter.calls).toBe(calls + 1);
    expect(await lastEvent(B)).toMatchObject({ reason_code: 'vault_forbidden' });
  });

  it('the adapter returns the same reasons against the real server as against the look-alike (policy 403, 404, happy path)', async () => {
    const real = new VaultKvV2Adapter({ timeoutMs: 10000 });
    const asB: VaultBindingForRead = { address: vault.address, kvMount: 'secret', approleMount: 'approle', roleId: roleB.roleId, secretId: roleB.secretId };
    const asA: VaultBindingForRead = { address: vault.address, kvMount: 'secret', approleMount: 'approle', roleId: roleA.roleId, secretId: roleA.secretId };
    expect(await real.read(asB, PATH_PW, 'password')).toEqual({ ok: false, reason: 'vault_forbidden' });
    expect(await real.read(asA, `tenants/${A}/discovery/absent`, 'password')).toEqual({ ok: false, reason: 'vault_not_found' });
    expect(await real.read(asA, PATH_PW, 'nope')).toEqual({ ok: false, reason: 'vault_field_missing' });
    expect(await real.read(asA, PATH_PW, 'password')).toEqual({ ok: true, value: PW_V2 });
    expect(await real.read({ ...asA, secretId: 'test-wrong-secret-id' }, PATH_PW, 'password')).toEqual({ ok: false, reason: 'vault_auth_failed' });
    expect(await real.read({ ...asA, approleMount: 'nomount' }, PATH_PW, 'password')).toMatchObject({ ok: false });
  });

  it('the token is revoked after each read: a login token cannot be reused', async () => {
    // Each login mints a token; revoke-self must remove it again, which the token accessor list shows.
    const before = (await api(vault.address, 'LIST', 'auth/token/accessors')).json?.data?.keys?.length ?? 0;
    expect(before).toBeGreaterThan(0); // the root token at least: the list call itself works
    const id = await createRef(A, 'ssh_password', PATH_PW, 'password');
    await resolve(id);
    await resolve(id);
    const after = (await api(vault.address, 'LIST', 'auth/token/accessors')).json?.data?.keys?.length ?? 0;
    expect(after).toBe(before); // two logins created two tokens and revoke-self removed both
  });

  it('an unreachable Vault is vault_unreachable with no fallback value anywhere (runs last: it stops the container)', async () => {
    const id = await createRef(A, 'ssh_password', PATH_PW, 'password');
    await vault.stop();
    running = false;
    const result = await resolve(id);
    expect(result).toEqual(UNRESOLVED);
    expect(JSON.stringify(result)).not.toMatch(/test-vault-password/);
    expect(await lastEvent(A)).toMatchObject({ credential_id: id, reason_code: 'vault_unreachable' });
    const row = await credentialRow(id);
    expect(row.c).not.toMatch(/test-vault-password|password"/);
    expect(JSON.parse(getEncryptionService().decrypt(JSON.parse(row.c)))).toEqual({ username: 'svc', secret_ref: reference(PATH_PW, 'password') });
  });
});
