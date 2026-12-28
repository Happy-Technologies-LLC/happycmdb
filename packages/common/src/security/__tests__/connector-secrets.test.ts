// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/** HAP-4188: which connection fields are stored encrypted, and how they are opened again. */

import { EncryptionService, resetEncryptionService } from '../../services/encryption.service';
import {
  CONNECTOR_SECRETS_UNREADABLE, mergeConnectionPatch, openConnection, sealConnection, splitConnection,
} from '../connector-secrets';

const service = new EncryptionService('test-connector-secrets-key-0123456789abcdef');

const fields = {
  endpoint: { type: 'string' }, port: { type: 'number' }, regions: { type: 'array' }, auth: { type: 'object' },
  token: { type: 'string', sensitive: true }, password: { type: 'password' }, passphrase: { type: 'string', format: 'password' },
};
const connection = {
  endpoint: 'https://fake-host.test', port: 443, regions: ['test-region-a', 'test-region-b'],
  token: 'test-token', password: 'test-password', passphrase: 'test-passphrase',
  undeclared: 'test-unknown', auth: { user: 'test-user' },
};

it.each([
  ['flat', fields],
  ['properties', { type: 'object', required: ['endpoint'], properties: fields }],
])('keeps only declared non-secret scalar fields readable for a %s schema', (_shape, schema) => {
  const sealed = sealConnection(connection, schema, service);

  expect(sealed.connection).toEqual({ endpoint: connection.endpoint, port: 443, regions: connection.regions });
  expect(service.decryptCredential(sealed.secrets!)).toEqual({
    token: 'test-token', password: 'test-password', passphrase: 'test-passphrase',
    undeclared: 'test-unknown', auth: { user: 'test-user' },
  });
  expect(openConnection(sealed.connection, sealed.secrets, service)).toEqual(connection);
});

it('stores a field the schema does not know encrypted', () => {
  const sealed = sealConnection({ endpoint: 'https://fake-host.test', undeclared: 'test-unknown' }, fields, service);
  expect(sealed.connection).toEqual({ endpoint: 'https://fake-host.test' });
  expect(service.decryptCredential(sealed.secrets!)).toEqual({ undeclared: 'test-unknown' });
});

it('treats a nested value under a declared non-secret field as secret', () => {
  const { readable, secret } = splitConnection(
    { endpoint: { key: 'test-key' }, regions: [{ key: 'test-key' }], port: null }, fields);
  expect(readable).toEqual({ port: null });
  expect(Object.keys(secret)).toEqual(['endpoint', 'regions']);
});

it.each([undefined, null, {}, 'string', [], { properties: null }])('treats every field as secret for the schema %j', schema => {
  expect(splitConnection({ endpoint: 'test-endpoint' }, schema).readable).toEqual({});
});

it('does not take a declaration from an inherited property name, and keeps __proto__ a key', () => {
  const submitted = JSON.parse('{"constructor":"test-a","toString":"test-b","__proto__":"test-c"}');
  const sealed = sealConnection(submitted, fields, service);
  expect(sealed.connection).toEqual({});
  expect(JSON.stringify(openConnection(sealed.connection, sealed.secrets, service))).toBe(JSON.stringify(submitted));
});

describe('without an encryption key', () => {
  let key: string | undefined;
  beforeEach(() => {
    key = process.env['CREDENTIAL_ENCRYPTION_KEY'];
    delete process.env['CREDENTIAL_ENCRYPTION_KEY'];
    resetEncryptionService();
  });
  afterEach(() => {
    if (key !== undefined) process.env['CREDENTIAL_ENCRYPTION_KEY'] = key;
    resetEncryptionService();
  });

  it('refuses to seal a secret rather than keep it readable', () => {
    expect(() => sealConnection({ password: 'test-password' }, fields)).toThrow();
  });

  it('still seals and opens a connection that holds no secret', () => {
    const sealed = sealConnection({ endpoint: 'https://fake-host.test' }, fields);
    expect(sealed).toEqual({ connection: { endpoint: 'https://fake-host.test' }, secrets: null, secretsBytes: 0, secretsNodes: 0 });
    expect(openConnection(sealed.connection, null)).toEqual({ endpoint: 'https://fake-host.test' });
  });
});

it('fails with a fixed message when the stored secrets cannot be decrypted', () => {
  const sealed = sealConnection({ password: 'test-password' }, fields, service);
  const other = new EncryptionService('test-connector-secrets-other-key-0123456789');
  expect(() => openConnection({}, sealed.secrets, other)).toThrow(new Error(CONNECTOR_SECRETS_UNREADABLE));
  expect(() => openConnection({}, 'test-not-an-envelope', service)).toThrow(new Error(CONNECTOR_SECRETS_UNREADABLE));
  const notAnObject = service.encryptCredential(['test-value'] as never);
  expect(() => openConnection({}, notAnObject, service)).toThrow(new Error(CONNECTOR_SECRETS_UNREADABLE));
});

it('prefers a readable value over the sealed one when a row holds both', () => {
  const sealed = sealConnection({ token: 'test-older', password: 'test-password' }, fields, service);
  expect(openConnection({ token: 'test-newer' }, sealed.secrets, service))
    .toEqual({ token: 'test-newer', password: 'test-password' });
});

it.each([
  ['merges nested objects', { auth: { token: 'test-t', user: 'old' }, keep: 1 }, { auth: { user: 'new' } },
    { auth: { token: 'test-t', user: 'new' }, keep: 1 }],
  ['ignores a nested empty object', { auth: { token: 'test-t' } }, { auth: {}, added: {} }, { auth: { token: 'test-t' } }],
  ['replaces arrays, scalars and null', { list: [1, 2], auth: { token: 'test-t' } }, { list: [3], auth: null },
    { list: [3], auth: null }],
  ['replaces a scalar with an object', { auth: 'test-old' }, { auth: { user: 'new' } }, { auth: { user: 'new' } }],
  ['patches a null base', null, { user: 'new' }, { user: 'new' }],
])('patch %s', (_name, base, patch, expected) => {
  expect(mergeConnectionPatch(base, patch)).toEqual(expected);
});
