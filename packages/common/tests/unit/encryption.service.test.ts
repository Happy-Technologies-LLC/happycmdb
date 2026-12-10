// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Encryption Service Unit Tests
 *
 * Tests for AES-256-GCM encryption/decryption functionality
 */

import { createCipheriv, createDecipheriv, hkdfSync, pbkdf2Sync, randomBytes } from 'crypto';

import { EncryptionService, getEncryptionService, resetEncryptionService } from '../../src/services/encryption.service';
import type { EncryptedData } from '../../src/services/encryption.service';

describe('EncryptionService', () => {
  let encryptionService: EncryptionService;
  const testMasterKey = 'test-master-key-minimum-32-chars-long-12345';

  beforeEach(() => {
    resetEncryptionService();
    encryptionService = getEncryptionService(testMasterKey);
  });

  afterEach(() => {
    resetEncryptionService();
  });

  describe('constructor', () => {
    it('should throw error if no master key provided', () => {
      delete process.env['CREDENTIAL_ENCRYPTION_KEY'];
      expect(() => new EncryptionService()).toThrow(
        'CREDENTIAL_ENCRYPTION_KEY environment variable is required'
      );
    });

    it('should throw error if master key is too short', () => {
      expect(() => new EncryptionService('short')).toThrow(
        'CREDENTIAL_ENCRYPTION_KEY must be at least 32 characters long'
      );
    });

    it('should accept master key from environment variable', () => {
      process.env['CREDENTIAL_ENCRYPTION_KEY'] = testMasterKey;
      expect(() => new EncryptionService()).not.toThrow();
    });

    it('should accept master key from constructor parameter', () => {
      expect(() => new EncryptionService(testMasterKey)).not.toThrow();
    });
  });

  describe('encrypt', () => {
    it('should encrypt plaintext successfully', () => {
      const plaintext = 'sensitive data to encrypt';
      const encrypted = encryptionService.encrypt(plaintext);

      expect(encrypted).toHaveProperty('iv');
      expect(encrypted).toHaveProperty('encryptedData');
      expect(encrypted).toHaveProperty('authTag');
      expect(encrypted.iv).toBeTruthy();
      expect(encrypted.encryptedData).toBeTruthy();
      expect(encrypted.authTag).toBeTruthy();
    });

    it('should produce different ciphertext for same plaintext (unique IV)', () => {
      const plaintext = 'test data';
      const encrypted1 = encryptionService.encrypt(plaintext);
      const encrypted2 = encryptionService.encrypt(plaintext);

      expect(encrypted1.iv).not.toBe(encrypted2.iv);
      expect(encrypted1.encryptedData).not.toBe(encrypted2.encryptedData);
      expect(encrypted1.authTag).not.toBe(encrypted2.authTag);
    });

    it('should encrypt empty string', () => {
      const encrypted = encryptionService.encrypt('');
      expect(encrypted).toHaveProperty('iv');
      expect(encrypted).toHaveProperty('encryptedData');
      expect(encrypted).toHaveProperty('authTag');
    });

    it('should encrypt long strings', () => {
      const longText = 'a'.repeat(10000);
      const encrypted = encryptionService.encrypt(longText);
      expect(encrypted).toHaveProperty('encryptedData');
      expect(encrypted.encryptedData.length).toBeGreaterThan(0);
    });

    it('should encrypt special characters', () => {
      const specialText = '!@#$%^&*()_+-=[]{}|;:,.<>?/~`"\'\\';
      const encrypted = encryptionService.encrypt(specialText);
      expect(encrypted).toHaveProperty('encryptedData');
    });

    it('should encrypt unicode characters', () => {
      const unicodeText = 'Hello 世界 🌍';
      const encrypted = encryptionService.encrypt(unicodeText);
      expect(encrypted).toHaveProperty('encryptedData');
    });
  });

  describe('decrypt', () => {
    it('should decrypt encrypted data successfully', () => {
      const plaintext = 'sensitive data to encrypt and decrypt';
      const encrypted = encryptionService.encrypt(plaintext);
      const decrypted = encryptionService.decrypt(encrypted);

      expect(decrypted).toBe(plaintext);
    });

    it('should handle empty string round-trip', () => {
      const plaintext = '';
      const encrypted = encryptionService.encrypt(plaintext);
      const decrypted = encryptionService.decrypt(encrypted);

      expect(decrypted).toBe(plaintext);
    });

    it('should handle long strings round-trip', () => {
      const plaintext = 'a'.repeat(10000);
      const encrypted = encryptionService.encrypt(plaintext);
      const decrypted = encryptionService.decrypt(encrypted);

      expect(decrypted).toBe(plaintext);
    });

    it('should handle special characters round-trip', () => {
      const plaintext = '!@#$%^&*()_+-=[]{}|;:,.<>?/~`"\'\\';
      const encrypted = encryptionService.encrypt(plaintext);
      const decrypted = encryptionService.decrypt(encrypted);

      expect(decrypted).toBe(plaintext);
    });

    it('should handle unicode characters round-trip', () => {
      const plaintext = 'Hello 世界 🌍';
      const encrypted = encryptionService.encrypt(plaintext);
      const decrypted = encryptionService.decrypt(encrypted);

      expect(decrypted).toBe(plaintext);
    });

    it('should throw error if authentication tag is tampered', () => {
      const plaintext = 'test data';
      const encrypted = encryptionService.encrypt(plaintext);

      // Tamper with the auth tag
      const tamperedEncrypted: EncryptedData = {
        ...encrypted,
        authTag: Buffer.from('tampered', 'utf8').toString('base64'),
      };

      expect(() => encryptionService.decrypt(tamperedEncrypted)).toThrow('Decryption failed');
    });

    it('should throw error if encrypted data is tampered', () => {
      const plaintext = 'test data';
      const encrypted = encryptionService.encrypt(plaintext);

      // Tamper with the encrypted data
      const tamperedEncrypted: EncryptedData = {
        ...encrypted,
        encryptedData: 'tampered-data',
      };

      expect(() => encryptionService.decrypt(tamperedEncrypted)).toThrow('Decryption failed');
    });

    it('should throw error if IV is invalid', () => {
      const plaintext = 'test data';
      const encrypted = encryptionService.encrypt(plaintext);

      // Invalid IV
      const tamperedEncrypted: EncryptedData = {
        ...encrypted,
        iv: 'invalid',
      };

      expect(() => encryptionService.decrypt(tamperedEncrypted)).toThrow('Decryption failed');
    });
  });

  describe('encryptCredential', () => {
    it('should encrypt credential object successfully', () => {
      const credential = {
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        region: 'us-east-1',
      };

      const encrypted = encryptionService.encryptCredential(credential);
      expect(typeof encrypted).toBe('string');
      expect(encrypted.length).toBeGreaterThan(0);
    });

    it('should handle nested objects', () => {
      const credential = {
        aws: {
          accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
          secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        },
        metadata: {
          environment: 'production',
          tags: ['aws', 'prod'],
        },
      };

      const encrypted = encryptionService.encryptCredential(credential);
      expect(typeof encrypted).toBe('string');
    });

    it('should handle arrays', () => {
      const credential = {
        apiKeys: ['key1', 'key2', 'key3'],
        regions: ['us-east-1', 'us-west-2'],
      };

      const encrypted = encryptionService.encryptCredential(credential);
      expect(typeof encrypted).toBe('string');
    });
  });

  describe('decryptCredential', () => {
    it('should decrypt credential object successfully', () => {
      const original = {
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        region: 'us-east-1',
      };

      const encrypted = encryptionService.encryptCredential(original);
      const decrypted = encryptionService.decryptCredential(encrypted);

      expect(decrypted).toEqual(original);
    });

    it('should handle nested objects round-trip', () => {
      const original = {
        aws: {
          accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
          secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        },
        metadata: {
          environment: 'production',
          tags: ['aws', 'prod'],
        },
      };

      const encrypted = encryptionService.encryptCredential(original);
      const decrypted = encryptionService.decryptCredential(encrypted);

      expect(decrypted).toEqual(original);
    });

    it('should handle arrays round-trip', () => {
      const original = {
        apiKeys: ['key1', 'key2', 'key3'],
        regions: ['us-east-1', 'us-west-2'],
      };

      const encrypted = encryptionService.encryptCredential(original);
      const decrypted = encryptionService.decryptCredential(encrypted);

      expect(decrypted).toEqual(original);
    });

    it('should throw error for invalid encrypted string', () => {
      expect(() => encryptionService.decryptCredential('invalid-base64')).toThrow(
        'Failed to decrypt credential'
      );
    });
  });

  describe('redactCredential', () => {
    it('should redact password fields', () => {
      const credential = {
        username: 'admin',
        password: 'secret123',
      };

      const redacted = encryptionService.redactCredential(credential);
      expect(redacted.username).toBe('admin');
      expect(redacted.password).toBe('***REDACTED***');
    });

    it('should redact secret fields', () => {
      const credential = {
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      };

      const redacted = encryptionService.redactCredential(credential);
      // accessKeyId contains "key" which matches the sensitive key pattern, so it is also redacted
      expect(redacted.accessKeyId).toBe('***REDACTED***');
      expect(redacted.secretAccessKey).toBe('***REDACTED***');
    });

    it('should redact key fields', () => {
      const credential = {
        apiKey: 'sk-1234567890abcdef',
        privateKey: '-----BEGIN RSA PRIVATE KEY-----',
      };

      const redacted = encryptionService.redactCredential(credential);
      expect(redacted.apiKey).toBe('***REDACTED***');
      expect(redacted.privateKey).toBe('***REDACTED***');
    });

    it('should redact token fields', () => {
      const credential = {
        accessToken: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
        refreshToken: 'refresh-token-123',
      };

      const redacted = encryptionService.redactCredential(credential);
      expect(redacted.accessToken).toBe('***REDACTED***');
      expect(redacted.refreshToken).toBe('***REDACTED***');
    });

    it('should redact passphrase fields', () => {
      const credential = {
        username: 'user',
        passphrase: 'my-passphrase',
      };

      const redacted = encryptionService.redactCredential(credential);
      expect(redacted.username).toBe('user');
      expect(redacted.passphrase).toBe('***REDACTED***');
    });

    it('should handle case-insensitive field names', () => {
      const credential = {
        PASSWORD: 'secret',
        SecretKey: 'key123',
        ApiToken: 'token456',
      };

      const redacted = encryptionService.redactCredential(credential);
      expect(redacted.PASSWORD).toBe('***REDACTED***');
      expect(redacted.SecretKey).toBe('***REDACTED***');
      expect(redacted.ApiToken).toBe('***REDACTED***');
    });

    it('should not redact non-sensitive fields', () => {
      const credential = {
        username: 'admin',
        region: 'us-east-1',
        environment: 'production',
      };

      const redacted = encryptionService.redactCredential(credential);
      expect(redacted.username).toBe('admin');
      expect(redacted.region).toBe('us-east-1');
      expect(redacted.environment).toBe('production');
    });

    it('should handle null and undefined', () => {
      expect(encryptionService.redactCredential(null)).toBe(null);
      expect(encryptionService.redactCredential(undefined)).toBe(undefined);
    });

    it('should handle non-object types', () => {
      expect(encryptionService.redactCredential('string')).toBe('string');
      expect(encryptionService.redactCredential(123)).toBe(123);
      expect(encryptionService.redactCredential(true)).toBe(true);
    });
  });

  describe('singleton pattern', () => {
    it('should return the same instance', () => {
      const instance1 = getEncryptionService(testMasterKey);
      // Call without masterKey so the singleton is returned (passing masterKey forces a new instance)
      const instance2 = getEncryptionService();
      expect(instance1).toBe(instance2);
    });

    it('should allow reset for testing', () => {
      const instance1 = getEncryptionService(testMasterKey);
      resetEncryptionService();
      const instance2 = getEncryptionService(testMasterKey);
      expect(instance1).not.toBe(instance2);
    });
  });

  describe('envelope v2 (per-value salt) and legacy values', () => {
    const LEGACY_SALT = 'happycmdb-cmdb-encryption-salt';

    const V2_KEK_SALT = 'happycmdb-cmdb-credential-v2-kek';
    const V2_HKDF_INFO = 'happycmdb-cred-v2';
    const legacyKey = (master = testMasterKey) => pbkdf2Sync(master, LEGACY_SALT, 100000, 32, 'sha256');
    /** The v2 key, derived independently of the service: PBKDF2 once, then HKDF over the value salt. */
    const v2Key = (salt: Buffer, master = testMasterKey) =>
      Buffer.from(hkdfSync('sha256', pbkdf2Sync(master, V2_KEK_SALT, 100000, 32, 'sha256'), salt, V2_HKDF_INFO, 32));

    /**
     * Builds an envelope straight from node:crypto, independent of the service. salt === null builds a
     * legacy envelope. `keyedWith: 'legacy'` seals with the legacy key whatever the labels say.
     */
    function buildEnvelope(plaintext: string, salt: Buffer | null, version?: number, keyedWith?: 'legacy'): EncryptedData {
      const key = salt === null || keyedWith === 'legacy' ? legacyKey() : v2Key(salt);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const encryptedData = cipher.update(plaintext, 'utf8', 'base64') + cipher.final('base64');
      return {
        ...(salt === null && version === undefined ? {} : { v: version ?? 2, salt: (salt as Buffer).toString('base64') }),
        iv: iv.toString('base64'),
        encryptedData,
        authTag: cipher.getAuthTag().toString('base64'),
      };
    }
    const toCredentialString = (envelope: EncryptedData) => Buffer.from(JSON.stringify(envelope)).toString('base64');

    it('writes v: 2 with a 16-byte salt and round-trips through encrypt/decrypt and the credential wrappers', () => {
      const encrypted = encryptionService.encrypt('round-trip secret');

      expect(encrypted.v).toBe(2);
      expect(Buffer.from(encrypted.salt as string, 'base64')).toHaveLength(16);
      expect(encryptionService.decrypt(encrypted)).toBe('round-trip secret');

      const credential = { username: 'test-user', password: 'test-password-1' };
      const wrapped = encryptionService.encryptCredential(credential);
      const inner = JSON.parse(Buffer.from(wrapped, 'base64').toString('utf8'));
      expect(inner.v).toBe(2);
      expect(encryptionService.decryptCredential(wrapped)).toEqual(credential);
    });

    it('uses a fresh salt, IV and ciphertext for every encryption of the same plaintext', () => {
      const first = encryptionService.encrypt('same plaintext');
      const second = encryptionService.encrypt('same plaintext');

      expect(first.salt).not.toBe(second.salt);
      expect(first.iv).not.toBe(second.iv);
      expect(first.encryptedData).not.toBe(second.encryptedData);
    });

    it('derives the v2 key from the value salt (independent derivation decrypts it)', () => {
      const encrypted = encryptionService.encrypt('independent check');
      const key = v2Key(Buffer.from(encrypted.salt as string, 'base64'));
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(encrypted.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(encrypted.authTag, 'base64'));
      expect(decipher.update(encrypted.encryptedData, 'base64', 'utf8') + decipher.final('utf8')).toBe('independent check');
    });

    it('still decrypts a legacy fixed-salt envelope, directly and through decryptCredential', () => {
      const legacy = buildEnvelope('legacy secret', null);
      expect(legacy).not.toHaveProperty('v');
      expect(legacy).not.toHaveProperty('salt');
      expect(encryptionService.decrypt(legacy)).toBe('legacy secret');

      const credential = { token: 'fake-sk-0000' };
      const wrapped = toCredentialString(buildEnvelope(JSON.stringify(credential), null));
      expect(encryptionService.decryptCredential(wrapped)).toEqual(credential);
    });

    it('accepts a v2 envelope built independently with a canonical salt', () => {
      expect(encryptionService.decrypt(buildEnvelope('v2 independent', randomBytes(16)))).toBe('v2 independent');
    });

    describe('rejects, fail closed with "Decryption failed"', () => {
      const flip = (value: string) => Buffer.from(value, 'base64').map(byte => byte ^ 0xff).toString('base64');

      it('a flipped authTag or flipped encryptedData', () => {
        const encrypted = encryptionService.encrypt('tamper me');
        expect(() => encryptionService.decrypt({ ...encrypted, authTag: flip(encrypted.authTag) })).toThrow('Decryption failed');
        expect(() => encryptionService.decrypt({ ...encrypted, encryptedData: flip(encrypted.encryptedData) })).toThrow('Decryption failed');
      });

      it('a salt replaced by another valid 16-byte salt', () => {
        const encrypted = encryptionService.encrypt('tamper me');
        const other = randomBytes(16).toString('base64');
        expect(other).not.toBe(encrypted.salt);
        expect(() => encryptionService.decrypt({ ...encrypted, salt: other })).toThrow('Decryption failed');
      });

      it('a v2 value with v deleted (downgrade: never tried with the legacy key)', () => {
        const { v: _v, ...downgraded } = encryptionService.encrypt('tamper me');
        expect(() => encryptionService.decrypt(downgraded)).toThrow('Decryption failed');
      });

      it('a v2 value whose salt is deleted', () => {
        const { salt: _salt, ...saltless } = encryptionService.encrypt('tamper me');
        expect(() => encryptionService.decrypt(saltless)).toThrow('Decryption failed');
      });

      it('an unsupported version, even when the value is otherwise valid', () => {
        const valid = buildEnvelope('future', randomBytes(16));
        expect(() => encryptionService.decrypt({ ...valid, v: 3 })).toThrow('Decryption failed');
        expect(() => encryptionService.decrypt({ ...valid, v: 1 })).toThrow('Decryption failed');
        expect(() => encryptionService.decrypt({ ...valid, v: null as unknown as number })).toThrow('Decryption failed');
      });

      it('a salt of 15 bytes, even when the value was genuinely encrypted under it', () => {
        expect(() => encryptionService.decrypt(buildEnvelope('short salt', randomBytes(15)))).toThrow('Decryption failed');
      });

      it('non-canonical base64 spellings of a salt under which the value was genuinely encrypted', () => {
        const zeroSalt = Buffer.alloc(16);
        const valid = buildEnvelope('canonical only', zeroSalt);
        expect(valid.salt).toBe('AAAAAAAAAAAAAAAAAAAAAA==');
        expect(encryptionService.decrypt(valid)).toBe('canonical only');
        // Same 16 bytes: unpadded, and non-zero trailing bits in the last group.
        expect(() => encryptionService.decrypt({ ...valid, salt: 'AAAAAAAAAAAAAAAAAAAAAA' })).toThrow('Decryption failed');
        expect(() => encryptionService.decrypt({ ...valid, salt: 'AAAAAAAAAAAAAAAAAAAAAB==' })).toThrow('Decryption failed');
      });

      it('a legacy envelope with a salt added', () => {
        const legacy = buildEnvelope('legacy', null);
        expect(encryptionService.decrypt(legacy)).toBe('legacy');
        expect(() => encryptionService.decrypt({ ...legacy, salt: randomBytes(16).toString('base64') })).toThrow('Decryption failed');
      });

      it('a legacy-key ciphertext labelled v: 2 with a missing, 15-byte or unpadded salt (no fail-open to the legacy key)', () => {
        const labelled = buildEnvelope('legacy key, v2 label', randomBytes(16), 2, 'legacy');
        const { salt: _salt, ...saltless } = labelled;
        expect(() => encryptionService.decrypt(saltless)).toThrow('Decryption failed');
        expect(() => encryptionService.decrypt({ ...labelled, salt: randomBytes(15).toString('base64') })).toThrow('Decryption failed');
        expect(() => encryptionService.decrypt({ ...labelled, salt: randomBytes(17).toString('base64') })).toThrow('Decryption failed');
        expect(() => encryptionService.decrypt({ ...labelled, salt: labelled.salt?.replace(/=+$/, '') })).toThrow('Decryption failed');
        // and with a valid salt the legacy key still does not open a v2 value
        expect(() => encryptionService.decrypt(labelled)).toThrow('Decryption failed');
        // the same plaintext sealed as a genuine legacy value (no v) does decrypt
        expect(encryptionService.decrypt(buildEnvelope('legacy key, v2 label', null))).toBe('legacy key, v2 label');
      });

      it('a v2 value under a different master key, also after the sealing instance has warmed its key', () => {
        const other = new EncryptionService('test-other-master-key-minimum-32-chars-0000');
        const encrypted = encryptionService.encrypt('master key bound');
        expect(encryptionService.decrypt(encrypted)).toBe('master key bound');
        expect(() => other.decrypt(encrypted)).toThrow('Decryption failed');
        // each instance keeps to its own master key in either order
        const otherEncrypted = other.encrypt('other bound');
        expect(other.decrypt(otherEncrypted)).toBe('other bound');
        expect(() => encryptionService.decrypt(otherEncrypted)).toThrow('Decryption failed');
        expect(encryptionService.decrypt(encrypted)).toBe('master key bound');
      });

      it('and never puts key material or the master key in the error', () => {
        const encrypted = encryptionService.encrypt('no leaks');
        const key = v2Key(Buffer.from(encrypted.salt as string, 'base64'));
        const kek = pbkdf2Sync(testMasterKey, V2_KEK_SALT, 100000, 32, 'sha256');
        let message = '';
        try {
          encryptionService.decrypt({ ...encrypted, authTag: flip(encrypted.authTag) });
        } catch (error) {
          message = (error as Error).message;
        }
        expect(message).toContain('Decryption failed');
        expect(message).not.toContain(testMasterKey);
        expect(message).not.toContain(key.toString('hex'));
        expect(message).not.toContain(key.toString('base64'));
        expect(message).not.toContain(kek.toString('hex'));
        expect(message).not.toContain(kek.toString('base64'));
      });
    });

    describe('key derivation cost', () => {
      let pbkdf2: jest.SpyInstance;

      beforeEach(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        pbkdf2 = jest.spyOn(require('crypto'), 'pbkdf2Sync');
      });
      afterEach(() => pbkdf2.mockRestore());

      it('runs PBKDF2 at most once per process for any number of distinct v2 values, on encrypt and decrypt', () => {
        const service = new EncryptionService(testMasterKey);
        expect(pbkdf2).not.toHaveBeenCalled(); // not in the constructor
        const values = Array.from({ length: 1100 }, (_, i) => service.encrypt(`secret-${i}`));
        expect(new Set(values.map(value => value.salt)).size).toBe(1100);
        values.forEach((value, i) => expect(service.decrypt(value)).toBe(`secret-${i}`));
        // a second pass over a working set larger than any bounded cache is as cheap
        values.forEach((value, i) => expect(service.decrypt(value)).toBe(`secret-${i}`));
        expect(pbkdf2).toHaveBeenCalledTimes(1);
      });

      it('a fresh instance (a restart) stretches once and still opens values sealed by another instance', () => {
        const sealed = Array.from({ length: 20 }, (_, i) => new EncryptionService(testMasterKey).encrypt(`s-${i}`));
        pbkdf2.mockClear();
        const service = new EncryptionService(testMasterKey);
        sealed.forEach((value, i) => expect(service.decrypt(value)).toBe(`s-${i}`));
        expect(pbkdf2).toHaveBeenCalledTimes(1);
      });

      it('derives the legacy key once, lazily on the first legacy decrypt, not in the constructor', () => {
        pbkdf2.mockClear();
        const service = new EncryptionService(testMasterKey);
        expect(pbkdf2).not.toHaveBeenCalled();
        const legacy = buildEnvelope('legacy', null);
        pbkdf2.mockClear();
        service.decrypt(legacy);
        service.decrypt(legacy);
        expect(pbkdf2).toHaveBeenCalledTimes(1);
      });
    });
  });
});
