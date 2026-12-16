// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { isSecretRefCredentials, parseSecretRefCredentials, pathWithinPrefix, vaultAddressUrl } from '../secret-ref';

const ref = { provider: 'vault', path: 'tenants/a/discovery/linux-ro', field: 'password' };
const good = { username: 'svc-discovery', secret_ref: ref };

describe('parseSecretRefCredentials', () => {
  it.each(['ssh_password', 'ssh_key'])('accepts a %s reference with and without a port', (protocol) => {
    expect(parseSecretRefCredentials(protocol, good)).toEqual({ ok: true, username: 'svc-discovery', ref });
    expect(parseSecretRefCredentials(protocol, { ...good, port: 2222 })).toEqual({ ok: true, username: 'svc-discovery', port: 2222, ref });
  });

  it.each<[string, string, unknown]>([
    ['a passphrase beside secret_ref on ssh_key', 'ssh_key', { ...good, passphrase: 'test-passphrase-1' }],
    ['a password beside secret_ref on ssh_password', 'ssh_password', { ...good, password: 'test-password-1' }],
    ['a private_key beside secret_ref', 'ssh_key', { ...good, private_key: 'fake-key-1' }],
    ['a token beside secret_ref', 'ssh_password', { ...good, token: 'fake-token-1' }],
    ['an unknown key', 'ssh_password', { ...good, extra: 1 }],
    ['a missing username', 'ssh_password', { secret_ref: ref }],
    ['an empty username', 'ssh_password', { ...good, username: '' }],
    ['a username with a control character', 'ssh_password', { ...good, username: 'a\nb' }],
    ['an over-long username', 'ssh_password', { ...good, username: 'u'.repeat(257) }],
    ['a non-vault provider', 'ssh_password', { ...good, secret_ref: { ...ref, provider: 'aws' } }],
    ['an extra key inside secret_ref', 'ssh_password', { ...good, secret_ref: { ...ref, version: 2 } }],
    ['a missing field key', 'ssh_password', { ...good, secret_ref: { provider: 'vault', path: ref.path } }],
    ['a .. segment', 'ssh_password', { ...good, secret_ref: { ...ref, path: 'tenants/a/../b/x' } }],
    ['a . segment', 'ssh_password', { ...good, secret_ref: { ...ref, path: 'tenants/./x' } }],
    ['an empty segment (//)', 'ssh_password', { ...good, secret_ref: { ...ref, path: 'tenants//x' } }],
    ['a leading slash', 'ssh_password', { ...good, secret_ref: { ...ref, path: '/tenants/a/x' } }],
    ['a trailing slash', 'ssh_password', { ...good, secret_ref: { ...ref, path: 'tenants/a/x/' } }],
    ['a percent-encoded dot segment', 'ssh_password', { ...good, secret_ref: { ...ref, path: 'tenants/%2e%2e/x' } }],
    ['a backslash', 'ssh_password', { ...good, secret_ref: { ...ref, path: 'tenants\\a' } }],
    ['a control character in the path', 'ssh_password', { ...good, secret_ref: { ...ref, path: 'tenants/a\u0000/x' } }],
    ['an over-long path', 'ssh_password', { ...good, secret_ref: { ...ref, path: 'a'.repeat(513) } }],
    ['a non-string field', 'ssh_password', { ...good, secret_ref: { ...ref, field: 7 } }],
    ['a field with a slash', 'ssh_password', { ...good, secret_ref: { ...ref, field: 'a/b' } }],
    ['a non-SSH protocol', 'api_key', good],
    ['an undefined protocol', undefined as unknown as string, good],
    ['a string port', 'ssh_password', { ...good, port: '22' }],
    ['port 0', 'ssh_password', { ...good, port: 0 }],
    ['port 65536', 'ssh_password', { ...good, port: 65536 }],
    ['a null secret_ref', 'ssh_password', { username: 'u', secret_ref: null }],
    ['an array instead of the object', 'ssh_password', []],
    ['no reference at all', 'ssh_password', { username: 'u', password: 'test-password-1' }],
  ])('refuses %s', (_label, protocol, credentials) => {
    expect(parseSecretRefCredentials(protocol, credentials)).toEqual({ ok: false });
  });
});

describe('isSecretRefCredentials', () => {
  it('is true for an own secret_ref key whatever it holds, false otherwise', () => {
    expect(isSecretRefCredentials({ secret_ref: null })).toBe(true);
    expect(isSecretRefCredentials({ username: 'u', password: 'test-password-1' })).toBe(false);
    expect(isSecretRefCredentials(null)).toBe(false);
    expect(isSecretRefCredentials(Object.create({ secret_ref: ref }))).toBe(false);
  });
});

describe('pathWithinPrefix', () => {
  it('holds only on a segment boundary', () => {
    expect(pathWithinPrefix('tenants/a/x', 'tenants/a')).toBe(true);
    expect(pathWithinPrefix('tenants/a', 'tenants/a')).toBe(true);
    expect(pathWithinPrefix('tenants/a/x/y/z', 'tenants/a')).toBe(true);
    expect(pathWithinPrefix('tenants/ab/x', 'tenants/a')).toBe(false);
    expect(pathWithinPrefix('tenants/b/x', 'tenants/a')).toBe(false);
    expect(pathWithinPrefix('tenants', 'tenants/a')).toBe(false);
  });
});

describe('vaultAddressUrl', () => {
  it('accepts https and literal loopback http only, without userinfo, query or fragment', () => {
    for (const ok of ['https://vault.example.test', 'https://vault.example.test:8200/prefix', 'http://127.0.0.1:8200', 'http://127.4.5.6', 'http://[::1]:8200']) {
      expect([ok, vaultAddressUrl(ok) !== null]).toEqual([ok, true]);
    }
    for (const bad of ['http://vault.example.test', 'http://localhost:8200', 'file:///etc/passwd', 'https://u:p@vault.example.test', 'https://user@vault.example.test',
      'https://vault.example.test?x=1', 'https://vault.example.test#f', 'ftp://127.0.0.1', '', 'https://']) {
      expect([bad, vaultAddressUrl(bad)]).toEqual([bad, null]);
    }
  });
});
