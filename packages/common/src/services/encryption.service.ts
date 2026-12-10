// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Encryption Service
 *
 * Provides secure encryption/decryption of sensitive data using AES-256-GCM.
 * This service is used to encrypt discovery credentials before storing them in PostgreSQL.
 *
 * Security Features:
 * - AES-256-GCM authenticated encryption
 * - Unique IV (Initialization Vector) for each encryption operation
 * - PBKDF2 key derivation from the master key with a random 16-byte salt per value (envelope v2)
 * - Authentication tag verification to detect tampering
 *
 * Envelope versions:
 * - v2 (written by `encrypt`): { v: 2, salt, iv, encryptedData, authTag }; the AES key is
 *   PBKDF2(masterKey, salt) with the value's own random salt.
 * - legacy (no `v`, no `salt`; still decrypted): the AES key is PBKDF2(masterKey, fixed salt).
 *
 * Environment Variables:
 * - CREDENTIAL_ENCRYPTION_KEY: Master encryption key (required, min 32 chars)
 */

import { createCipheriv, createDecipheriv, randomBytes, pbkdf2Sync } from 'crypto';

/**
 * Encrypted data structure for AES-256-GCM
 */
export interface EncryptedData {
  v?: number;           // Envelope version: 2 for per-value salt; absent for legacy fixed-salt values
  salt?: string;        // PBKDF2 salt (base64, 16 bytes); present exactly when v === 2
  iv: string;           // Initialization Vector (base64)
  encryptedData: string; // Encrypted data (base64)
  authTag: string;      // Authentication tag (base64)
}

/** Fixed PBKDF2 salt of legacy (pre-v2) values. Used only to decrypt them; never for new values. */
const LEGACY_FIXED_SALT = 'happycmdb-cmdb-encryption-salt';
const PBKDF2_ITERATIONS = 100000;
const PBKDF2_DIGEST = 'sha256';
const SALT_LENGTH = 16;
const DEFAULT_KEY_CACHE_MAX = 1024;

export interface EncryptionServiceOptions {
  /** Capacity of the in-memory LRU of derived v2 keys (integer >= 1, default 1024). */
  keyCacheMax?: number;
}

/**
 * Encryption Service - Handles AES-256-GCM encryption/decryption
 */
export class EncryptionService {
  private readonly algorithm = 'aes-256-gcm';
  private readonly ivLength = 12; // 96 bits for GCM mode
  private readonly keyLength = 32; // 256 bits for AES-256
  private readonly masterKey: string;
  private readonly keyCacheMax: number;
  // Key for legacy fixed-salt values, derived on the first legacy decrypt.
  private legacyKey: Buffer | null = null;
  // LRU of derived v2 keys by canonical base64 salt (Map iteration order = recency). Memory only.
  private readonly keyCache = new Map<string, Buffer>();

  constructor(masterKey?: string, options: EncryptionServiceOptions = {}) {
    const key = masterKey || process.env['CREDENTIAL_ENCRYPTION_KEY'];

    if (!key) {
      throw new Error(
        'CREDENTIAL_ENCRYPTION_KEY environment variable is required for encryption service'
      );
    }

    if (key.length < 32) {
      throw new Error(
        'CREDENTIAL_ENCRYPTION_KEY must be at least 32 characters long'
      );
    }

    const keyCacheMax = options.keyCacheMax ?? DEFAULT_KEY_CACHE_MAX;
    if (!Number.isInteger(keyCacheMax) || keyCacheMax < 1) {
      throw new Error('keyCacheMax must be an integer of at least 1');
    }

    this.masterKey = key;
    this.keyCacheMax = keyCacheMax;
  }

  private deriveKey(salt: Buffer | string): Buffer {
    return pbkdf2Sync(this.masterKey, salt, PBKDF2_ITERATIONS, this.keyLength, PBKDF2_DIGEST);
  }

  /**
   * Select the AES key for an envelope by version. Fails closed: a value that does not
   * carry a consistent version/salt pair is never decrypted with a guessed key.
   */
  private keyFor(encrypted: EncryptedData): Buffer {
    const { v, salt } = encrypted;

    if (v === undefined) {
      if (salt !== undefined) {
        throw new Error('Malformed envelope: salt without version');
      }
      this.legacyKey ??= this.deriveKey(LEGACY_FIXED_SALT);
      return this.legacyKey;
    }

    if (v !== 2) {
      throw new Error('Unsupported envelope version');
    }

    // Canonical base64 of exactly 16 bytes; re-encoding refuses non-canonical spellings.
    if (typeof salt !== 'string') {
      throw new Error('Malformed envelope: invalid salt');
    }
    const saltBytes = Buffer.from(salt, 'base64');
    if (saltBytes.length !== SALT_LENGTH || saltBytes.toString('base64') !== salt) {
      throw new Error('Malformed envelope: invalid salt');
    }

    const cached = this.keyCache.get(salt);
    if (cached !== undefined) {
      this.keyCache.delete(salt);
      this.keyCache.set(salt, cached); // refresh recency
      return cached;
    }

    const derived = this.deriveKey(saltBytes);
    if (this.keyCache.size >= this.keyCacheMax) {
      this.keyCache.delete(this.keyCache.keys().next().value as string); // evict least recently used
    }
    this.keyCache.set(salt, derived);
    return derived;
  }

  /**
   * Encrypt plaintext string using AES-256-GCM with a fresh random salt (envelope v2)
   *
   * @param plaintext - The data to encrypt
   * @returns EncryptedData object containing version, salt, IV, encrypted data, and auth tag
   * @throws Error if encryption fails
   */
  encrypt(plaintext: string): EncryptedData {
    try {
      // A unique salt per value, so every value has its own derived key
      const salt = randomBytes(SALT_LENGTH);
      const key = this.deriveKey(salt);

      // Generate a unique IV for this encryption
      const iv = randomBytes(this.ivLength);

      // Create cipher with AES-256-GCM
      const cipher = createCipheriv(this.algorithm, key, iv);

      // Encrypt the data
      let encrypted = cipher.update(plaintext, 'utf8', 'base64');
      encrypted += cipher.final('base64');

      // Get the authentication tag
      const authTag = cipher.getAuthTag();

      return {
        v: 2,
        salt: salt.toString('base64'),
        iv: iv.toString('base64'),
        encryptedData: encrypted,
        authTag: authTag.toString('base64'),
      };
    } catch (error) {
      throw new Error(`Encryption failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Decrypt encrypted data using AES-256-GCM (v2 per-value salt, or legacy fixed salt when `v` is absent)
   *
   * @param encrypted - The EncryptedData object to decrypt
   * @returns Decrypted plaintext string
   * @throws Error if decryption fails, the envelope is malformed or of an unsupported version,
   *   or the authentication tag doesn't match (tampering detected)
   */
  decrypt(encrypted: EncryptedData): string {
    try {
      const key = this.keyFor(encrypted);

      // Convert base64 strings back to buffers
      const iv = Buffer.from(encrypted.iv, 'base64');
      const authTag = Buffer.from(encrypted.authTag, 'base64');

      // Create decipher with AES-256-GCM
      const decipher = createDecipheriv(this.algorithm, key, iv);

      // Set the authentication tag
      decipher.setAuthTag(authTag);

      // Decrypt the data
      let decrypted = decipher.update(encrypted.encryptedData, 'base64', 'utf8');
      decrypted += decipher.final('utf8');

      return decrypted;
    } catch (error) {
      // This could be a decryption error OR an authentication failure (tampering)
      throw new Error(`Decryption failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Encrypt a credential object (JSON serialization + encryption)
   *
   * @param credential - The credential object to encrypt
   * @returns Base64-encoded encrypted string suitable for database storage
   * @throws Error if encryption fails
   */
  encryptCredential(credential: any): string {
    try {
      // Serialize credential to JSON
      const json = JSON.stringify(credential);

      // Encrypt the JSON
      const encrypted = this.encrypt(json);

      // Encode the entire EncryptedData structure as JSON, then base64
      const encryptedJson = JSON.stringify(encrypted);
      return Buffer.from(encryptedJson).toString('base64');
    } catch (error) {
      throw new Error(
        `Failed to encrypt credential: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  /**
   * Decrypt a credential object (decryption + JSON deserialization)
   *
   * @param encryptedString - Base64-encoded encrypted credential from database
   * @returns Decrypted credential object
   * @throws Error if decryption or parsing fails
   */
  decryptCredential(encryptedString: string): any {
    try {
      // Decode base64 to get the EncryptedData JSON
      const encryptedJson = Buffer.from(encryptedString, 'base64').toString('utf8');

      // Parse the EncryptedData structure
      const encrypted: EncryptedData = JSON.parse(encryptedJson);

      // Decrypt the data
      const json = this.decrypt(encrypted);

      // Parse and return the credential object
      return JSON.parse(json);
    } catch (error) {
      throw new Error(
        `Failed to decrypt credential: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  /**
   * Redact sensitive values from credential objects for logging
   *
   * @param credential - Credential object to redact
   * @returns Redacted credential object safe for logging
   */
  redactCredential(credential: any): any {
    if (!credential || typeof credential !== 'object') {
      return credential;
    }

    const redacted = { ...credential };
    const sensitiveKeys = [
      'password',
      'secret',
      'key',
      'token',
      'passphrase',
      'private_key',
      'privateKey',
      'secretAccessKey',
      'clientSecret',
      'api_key',
      'apiKey',
    ];

    for (const [key, value] of Object.entries(redacted)) {
      const lowerKey = key.toLowerCase();
      if (sensitiveKeys.some(sensitiveKey => lowerKey.includes(sensitiveKey))) {
        redacted[key] = typeof value === 'string' && value.length > 0 ? '***REDACTED***' : value;
      }
    }

    return redacted;
  }
}

// Singleton instance
let encryptionService: EncryptionService | null = null;

/**
 * Get the singleton EncryptionService instance
 *
 * @param masterKey - Optional master key (for testing). Uses env var in production.
 * @returns EncryptionService instance
 */
export function getEncryptionService(masterKey?: string): EncryptionService {
  if (!encryptionService || masterKey) {
    encryptionService = new EncryptionService(masterKey);
  }
  return encryptionService;
}

/**
 * Reset the singleton instance (for testing)
 */
export function resetEncryptionService(): void {
  encryptionService = null;
}
