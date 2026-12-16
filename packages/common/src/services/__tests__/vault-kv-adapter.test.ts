// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// The real adapter against a local http server that speaks Vault's wire shapes (the external system, not a mock of the
// code under test). The same expectations are re-checked against a real Vault in
// packages/database/.../secret-ref-resolver.container.test.ts. Unit config: no fetch, no stubs.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { VaultKvV2Adapter, type VaultBindingForRead } from '../vault-kv-adapter';

const VALUE = 'test-secret-value-7f3a';
const TOKEN = 'fake-token-0000';
const SECRET_ID = 'test-secret-id-1111';
const ROLE_ID = 'test-role-id-2222';

interface Seen { method: string; url: string; token?: string; body: string }
type Handler = (req: http.IncomingMessage, res: http.ServerResponse, seen: Seen) => void;

let server: http.Server;
let origin: string;
let seen: Seen[];
let handler: Handler;
const hanging: http.ServerResponse[] = [];

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};
/** A Vault that logs in, serves one KV v2 secret and accepts revoke-self; each step can be overridden. */
const vault = (over: { login?: Handler; read?: Handler } = {}): Handler => (req, res, s) => {
  if (s.url === '/v1/auth/approle/login') return (over.login ?? ((_q, r) => json(r, 200, { auth: { client_token: TOKEN } })))(req, res, s);
  if (s.url === '/v1/auth/token/revoke-self') return json(res, 204, '');
  if (s.url.startsWith('/v1/secret/data/')) return (over.read ?? ((_q, r) => json(r, 200, { data: { data: { password: VALUE } } })))(req, res, s);
  return json(res, 404, { errors: [] });
};
const binding = (over: Partial<VaultBindingForRead> = {}): VaultBindingForRead =>
  ({ address: origin, kvMount: 'secret', approleMount: 'approle', roleId: ROLE_ID, secretId: SECRET_ID, ...over });
const adapter = new VaultKvV2Adapter({ timeoutMs: 1000 });
const urls = () => seen.map((s) => `${s.method} ${s.url}`);
const revoked = () => seen.filter((s) => s.url === '/v1/auth/token/revoke-self');

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const s: Seen = { method: req.method ?? '', url: req.url ?? '', token: req.headers['x-vault-token'] as string | undefined, body: Buffer.concat(chunks).toString('utf8') };
      seen.push(s);
      handler(req, res, s);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30000);
afterAll(async () => {
  hanging.forEach((res) => res.destroy());
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}, 30000);
beforeEach(() => {
  seen = [];
  handler = vault();
});

it('logs in, reads the field, sends the AppRole pair and the token, and revokes the token', async () => {
  expect(await adapter.read(binding(), 'tenants/a/disc-very.1', 'password')).toEqual({ ok: true, value: VALUE });
  expect(urls()).toEqual(['POST /v1/auth/approle/login', 'GET /v1/secret/data/tenants/a/disc-very.1', 'POST /v1/auth/token/revoke-self']);
  expect(JSON.parse(seen[0]!.body)).toEqual({ role_id: ROLE_ID, secret_id: SECRET_ID });
  expect([seen[1]!.token, seen[2]!.token]).toEqual([TOKEN, TOKEN]);
});

it('maps a login refusal to vault_auth_failed, makes no read and has no token to revoke', async () => {
  for (const status of [400, 403, 404]) {
    seen = [];
    handler = vault({ login: (_q, r) => json(r, status, { errors: ['denied'] }) });
    expect(await adapter.read(binding(), 'tenants/a/x', 'password')).toEqual({ ok: false, reason: 'vault_auth_failed' });
    expect(urls()).toEqual(['POST /v1/auth/approle/login']);
  }
});

it('maps a server error, a closed port and a stalled server to vault_unreachable', async () => {
  handler = vault({ login: (_q, r) => json(r, 503, { errors: ['sealed'] }) });
  expect(await adapter.read(binding(), 'tenants/a/x', 'password')).toEqual({ ok: false, reason: 'vault_unreachable' });
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const closed = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  expect(await adapter.read(binding({ address: closed }), 'tenants/a/x', 'password')).toEqual({ ok: false, reason: 'vault_unreachable' });
  handler = vault({ login: (_q, r) => { hanging.push(r); } });
  const started = Date.now();
  expect(await new VaultKvV2Adapter({ timeoutMs: 300 }).read(binding(), 'tenants/a/x', 'password')).toEqual({ ok: false, reason: 'vault_unreachable' });
  expect(Date.now() - started).toBeLessThan(3000);
});

it('maps read failures to their reasons and always revokes the token', async () => {
  const cases: Array<[Handler, string]> = [
    [(_q, r) => json(r, 403, { errors: ['permission denied'] }), 'vault_forbidden'],
    [(_q, r) => json(r, 404, { errors: [] }), 'vault_not_found'],
    [(_q, r) => json(r, 500, {}), 'vault_unreachable'],
    [(_q, r) => json(r, 200, { data: { data: { other: 'x' } } }), 'vault_field_missing'],
    [(_q, r) => json(r, 200, { data: { data: { password: '' } } }), 'vault_field_missing'],
    [(_q, r) => json(r, 200, { data: { data: { password: 12 } } }), 'vault_field_missing'],
    [(_q, r) => json(r, 200, { data: {} }), 'vault_malformed'],
    [(_q, r) => json(r, 200, 'not json {'), 'vault_malformed'],
    [(_q, r) => json(r, 200, JSON.stringify({ data: { data: { password: 'x'.repeat(70000) } } })), 'vault_malformed'],
    [(_q, r) => { r.writeHead(302, { Location: '/v1/secret/data/elsewhere' }); r.end(); }, 'vault_unreachable'],
  ];
  for (const [read, reason] of cases) {
    seen = [];
    handler = vault({ read });
    expect([reason, await adapter.read(binding(), 'tenants/a/x', 'password')]).toEqual([reason, { ok: false, reason }]);
    expect([reason, revoked().length]).toEqual([reason, 1]);
    expect(urls().some((u) => u.includes('elsewhere'))).toBe(false); // a redirect is never followed
  }
});

it('maps a login body without a client_token, an oversize or a non-JSON login body to vault_malformed', async () => {
  for (const login of [(_q: unknown, r: http.ServerResponse) => json(r, 200, { auth: {} }), (_q: unknown, r: http.ServerResponse) => json(r, 200, 'nope'),
    (_q: unknown, r: http.ServerResponse) => json(r, 200, JSON.stringify({ pad: 'x'.repeat(70000) }))]) {
    seen = [];
    handler = vault({ login });
    expect(await adapter.read(binding(), 'tenants/a/x', 'password')).toEqual({ ok: false, reason: 'vault_malformed' });
    expect(urls()).toEqual(['POST /v1/auth/approle/login']);
  }
});

it('refuses an http non-loopback address, userinfo, a query and a bad mount before any request', async () => {
  for (const over of [{ address: 'http://vault.example.test:8200' }, { address: 'https://user:test-pass@vault.example.test' }, { address: `${origin}?x=1` }, { address: 'file:///etc/passwd' }]) {
    expect(await adapter.read(binding(over), 'tenants/a/x', 'password')).toEqual({ ok: false, reason: 'vault_bad_address' });
  }
  expect(await adapter.read(binding({ kvMount: '../sys' }), 'tenants/a/x', 'password')).toEqual({ ok: false, reason: 'vault_malformed' });
  expect(await adapter.read(binding(), 'tenants/../x', 'password')).toEqual({ ok: false, reason: 'vault_malformed' });
  expect(seen).toEqual([]);
});

it('exposes none of the value, token, secret_id, role_id or URL in any failure result', async () => {
  const outcomes: unknown[] = [];
  for (const read of [(_q: unknown, r: http.ServerResponse) => json(r, 403, { errors: [VALUE, TOKEN] }), (_q: unknown, r: http.ServerResponse) => json(r, 200, `${VALUE} {`)]) {
    handler = vault({ read });
    outcomes.push(await adapter.read(binding(), 'tenants/a/x', 'password'));
  }
  handler = vault({ login: (_q, r) => json(r, 403, { errors: [SECRET_ID, ROLE_ID] }) });
  outcomes.push(await adapter.read(binding(), 'tenants/a/x', 'password'));
  const text = JSON.stringify(outcomes);
  for (const leak of [VALUE, TOKEN, SECRET_ID, ROLE_ID, origin, '127.0.0.1']) expect(text).not.toContain(leak);
});
