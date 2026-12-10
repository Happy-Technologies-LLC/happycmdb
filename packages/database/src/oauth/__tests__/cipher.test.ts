// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { createCipheriv, pbkdf2Sync, randomBytes } from 'crypto';

import { resetEncryptionService } from '@cmdb/common';

import { CmdbSecretCipher } from '../cipher';

const KEY = 'unit-test-encryption-key-with-32+-characters';

describe('CmdbSecretCipher', () => {
  beforeAll(() => {
    process.env['CREDENTIAL_ENCRYPTION_KEY'] = KEY;
    resetEncryptionService();
  });

  afterAll(() => {
    delete process.env['CREDENTIAL_ENCRYPTION_KEY'];
    resetEncryptionService();
  });

  it('round-trips a secret and never leaks plaintext into the ciphertext', () => {
    const cipher = new CmdbSecretCipher();
    const plaintext = JSON.stringify({ accessToken: 'sn-access-123', refreshToken: 'sn-refresh-456' });

    const ciphertext = cipher.encrypt(plaintext);

    expect(ciphertext).not.toContain('sn-access-123');
    expect(ciphertext).not.toContain('sn-refresh-456');
    expect(cipher.decrypt(ciphertext)).toBe(plaintext);
  });

  it('produces distinct ciphertext per call (random IV) but decrypts identically', () => {
    const cipher = new CmdbSecretCipher();

    const first = cipher.encrypt('same-secret');
    const second = cipher.encrypt('same-secret');

    expect(first).not.toBe(second);
    expect(cipher.decrypt(first)).toBe('same-secret');
    expect(cipher.decrypt(second)).toBe('same-secret');
  });

  it('rejects ciphertext that is not a valid envelope', () => {
    const cipher = new CmdbSecretCipher();
    const garbage = Buffer.from('not-a-valid-envelope', 'utf8').toString('base64');

    expect(() => cipher.decrypt(garbage)).toThrow();
  });

  const decodeEnvelope = (ciphertext: string) => JSON.parse(Buffer.from(ciphertext, 'base64').toString('utf8')) as Record<string, unknown>;
  const encodeEnvelope = (envelope: object) => Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64');

  it('seals a v2 envelope: v is 2 and each call carries its own 16-byte salt', () => {
    const cipher = new CmdbSecretCipher();

    const first = decodeEnvelope(cipher.encrypt('same-secret'));
    const second = decodeEnvelope(cipher.encrypt('same-secret'));

    expect(first['v']).toBe(2);
    expect(Buffer.from(first['salt'] as string, 'base64')).toHaveLength(16);
    expect(first['salt']).not.toBe(second['salt']);
  });

  it('still decrypts a legacy ciphertext (no v, fixed-salt key)', () => {
    const key = pbkdf2Sync(KEY, 'happycmdb-cmdb-encryption-salt', 100000, 32, 'sha256');
    const iv = randomBytes(12);
    const sealer = createCipheriv('aes-256-gcm', key, iv);
    const encryptedData = sealer.update('legacy-secret', 'utf8', 'base64') + sealer.final('base64');
    const legacy = encodeEnvelope({ iv: iv.toString('base64'), encryptedData, authTag: sealer.getAuthTag().toString('base64') });

    expect(new CmdbSecretCipher().decrypt(legacy)).toBe('legacy-secret');
  });

  it('rejects a v2 ciphertext whose salt was modified', () => {
    const cipher = new CmdbSecretCipher();
    const envelope = decodeEnvelope(cipher.encrypt('bound-secret'));
    const tampered = encodeEnvelope({ ...envelope, salt: randomBytes(16).toString('base64') });

    expect(() => cipher.decrypt(tampered)).toThrow('Decryption failed');
  });
});
