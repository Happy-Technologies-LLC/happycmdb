// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-3525: VaultBindingService on embedded PostgreSQL (PGlite) with the real migration 060.
import { fork } from 'child_process';
import { randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { inspect } from 'util';
import type { Pool } from 'pg';

process.env['CREDENTIAL_ENCRYPTION_KEY'] = randomBytes(32).toString('hex');
import { logger, getEncryptionService } from '@cmdb/common';
import { VaultBindingService } from '../vault-binding.service';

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
const pool = { query: async (text: string, params?: unknown[]) => ({ rows: await sql(text, params) }) } as unknown as Pool;
const service = new VaultBindingService(pool);

const [A, B] = [randomUUID(), randomUUID()];
const SECRET_ID = 'test-secret-id-aaaa-1111';
const input = (over: Record<string, unknown> = {}) => ({
  address: 'https://vault.example.test:8200', kvMount: 'secret', roleId: 'test-role-id-1', secretId: SECRET_ID, pathPrefix: `tenants/${A}`, ...over });
const stored = async (org: string) => (await sql('SELECT secret_id_enc::text AS enc, role_id, path_prefix, address FROM credential_vault_bindings WHERE organization_id = $1', [org]))[0];

beforeAll(async () => {
  await sql(readFileSync(join(__dirname, '../../migrations/060_credential_vault_bindings.sql'), 'utf8'), [], 'exec');
}, 30000);
afterAll(() => host.kill());

it('upsert returns a view without the secret_id or its envelope and stores the secret_id only in the AES envelope', async () => {
  const view = await service.upsert(A, input(), 'admin-1');
  expect(Object.keys(view).sort()).toEqual(['address', 'approleMount', 'kvMount', 'organizationId', 'pathPrefix', 'roleId', 'updatedAt']);
  expect(view).toMatchObject({ organizationId: A, approleMount: 'approle', pathPrefix: `tenants/${A}` });
  expect(JSON.stringify(view)).not.toContain(SECRET_ID);
  const row = await stored(A);
  expect(row?.['enc']).not.toContain(SECRET_ID);
  expect(JSON.parse(row?.['enc'] as string)).toEqual(expect.objectContaining({ iv: expect.any(String), encryptedData: expect.any(String), authTag: expect.any(String) }));
  expect(getEncryptionService().decrypt(JSON.parse(row?.['enc'] as string))).toBe(SECRET_ID);
  expect(JSON.stringify(await service.get(A))).not.toContain(SECRET_ID);
}, 30000);

it('getForResolution returns the decrypted secret_id; an absent organization, a bad id and an undecryptable envelope are null', async () => {
  expect(await service.getForResolution(A)).toMatchObject({ organizationId: A, secretId: SECRET_ID, roleId: 'test-role-id-1', kvMount: 'secret' });
  expect(await service.getForResolution(B)).toBeNull();
  expect(await service.getForResolution('not-a-uuid')).toBeNull();
  await sql(`INSERT INTO credential_vault_bindings (organization_id, address, kv_mount, role_id, secret_id_enc, path_prefix, created_by)
    VALUES ($1, 'https://vault.example.test', 'secret', 'test-role-id-2', $2, 'tenants/x', 'admin-1')`,
  [B, JSON.stringify({ iv: 'aaaa', encryptedData: 'bbbb', authTag: 'cccc' })]);
  expect(await service.getForResolution(B)).toBeNull(); // the row exists but is unusable
  expect(await service.get(B)).not.toBeNull();
  await sql('DELETE FROM credential_vault_bindings WHERE organization_id = $1', [B]);
}, 30000);

it('refuses a non-loopback http address, userinfo, a query, a prefix with .. and bad mounts, and writes nothing', async () => {
  const before = await stored(A);
  for (const bad of [{ address: 'http://vault.example.test' }, { address: 'https://user:test-pass-1@vault.example.test' }, { address: 'https://vault.example.test?x=1' },
    { address: 'file:///etc/passwd' }, { pathPrefix: 'tenants/../b' }, { pathPrefix: 'tenants/a/' }, { pathPrefix: '' }, { kvMount: '../sys' }, { approleMount: 'a b' },
    { roleId: '' }, { secretId: '' }]) {
    await expect(service.upsert(B, input(bad), 'admin-1')).rejects.toThrow('Invalid Vault binding');
  }
  await expect(service.upsert('not-a-uuid', input(), 'admin-1')).rejects.toThrow('Invalid Vault binding');
  expect(await stored(B)).toBeUndefined();
  expect(await stored(A)).toEqual(before);
  await expect(service.upsert(B, input({ address: 'http://127.0.0.1:8200', pathPrefix: `tenants/${B}` }), 'admin-1')).resolves.toMatchObject({ organizationId: B }); // literal loopback is allowed
}, 30000);

it('a second upsert replaces the first for the same organization only', async () => {
  const bBefore = await stored(B);
  await service.upsert(A, input({ roleId: 'test-role-id-9', secretId: 'test-secret-id-bbbb-2', pathPrefix: `tenants/${A}/next` }), 'admin-2');
  expect(await sql('SELECT count(*)::int AS n FROM credential_vault_bindings WHERE organization_id = $1', [A])).toEqual([{ n: 1 }]);
  expect(await service.getForResolution(A)).toMatchObject({ roleId: 'test-role-id-9', secretId: 'test-secret-id-bbbb-2', pathPrefix: `tenants/${A}/next` });
  expect(await stored(B)).toEqual(bBefore);
}, 30000);

it('delete removes the organization\'s row, the envelope with it, leaves every other row and reports whether there was one', async () => {
  await service.upsert(B, input({ pathPrefix: `tenants/${B}` }), 'admin-1');
  const aBefore = await stored(A);
  expect(await service.delete(B)).toBe(true);
  expect(await stored(B)).toBeUndefined();
  expect(await stored(A)).toEqual(aBefore);
  expect(await service.delete(B)).toBe(false);
  expect(await service.delete('not-a-uuid')).toBe(false);
  expect(await stored(A)).toEqual(aBefore);
}, 30000);

it('logs nothing that contains the secret_id, the role_id or the address, on success or failure', async () => {
  const spies = (['error', 'warn', 'info', 'debug', 'log'] as const).map((level) => jest.spyOn(logger, level as 'error'));
  const secret = 'test-secret-id-cccc-3';
  await service.upsert(B, input({ secretId: secret, pathPrefix: `tenants/${B}` }), 'admin-1');
  await service.getForResolution(B);
  await expect(service.upsert(B, input({ secretId: secret, pathPrefix: '../x' }), 'admin-1')).rejects.toThrow();
  await sql('UPDATE credential_vault_bindings SET secret_id_enc = $2 WHERE organization_id = $1', [B, JSON.stringify({ iv: 'a', encryptedData: 'b', authTag: 'c' })]);
  expect(await service.getForResolution(B)).toBeNull();
  const logged = inspect(spies.map((spy) => spy.mock.calls), { depth: 10 });
  for (const leak of [secret, 'test-role-id-1', 'vault.example.test']) expect(logged).not.toContain(leak);
}, 30000);
