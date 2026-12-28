// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Settings Controller
 *
 * Backs the /api/v1/settings* endpoints routed by GeneralSettings,
 * NotificationSettings, DatabaseSettings, and DiscoverySettings
 * (web-ui/src/components/settings/*), plus POST /api/v1/discovery/test-connection.
 */

import { Response } from 'express';
import { getNeo4jClient, getPostgresClient, getRedisClient } from '@cmdb/database';
import { getEncryptionService, logger } from '@cmdb/common';
import { AuthenticatedRequest } from '../../middleware/auth.middleware';
import { errorLogFields } from '../../utils/log-error';
import {
  DISCOVERY_PROVIDERS,
  DiscoveryProvider,
  testDiscoveryProviderConnection,
} from './settings/discovery-connection-test';

interface DatabaseStatusEntry {
  name: string;
  type: 'neo4j' | 'postgresql' | 'redis';
  status: 'connected' | 'disconnected' | 'error';
  details: {
    uri?: string;
    host?: string;
    port?: number;
    database?: string;
    version?: string;
  };
}

/**
 * Per-provider split of the DiscoverySettings.tsx `credentials` payload
 * into fields that must never be stored in plaintext.
 *
 * `sessionToken` (aws) and `password`/`passphrase` (ssh) are not sent by the
 * UI and not read by the connection test today; they are listed here so a
 * client that does send them gets them encrypted, never stored as config.
 */
const PROVIDER_SECRET_FIELDS: Record<DiscoveryProvider, string[]> = {
  aws: ['accessKeyId', 'secretAccessKey', 'sessionToken'],
  azure: ['clientSecret'],
  gcp: ['credentials'],
  ssh: ['privateKey', 'password', 'passphrase'],
};

/**
 * Per-provider non-secret keys stored as plain JSONB `config` and echoed back.
 * Derived from DiscoverySettings.tsx and the keys the connection test reads.
 * Any `credentials` key in neither list is refused before anything is stored.
 */
const PROVIDER_CONFIG_FIELDS: Record<DiscoveryProvider, string[]> = {
  aws: ['region'],
  azure: ['subscriptionId', 'tenantId', 'clientId'],
  gcp: ['projectId'],
  ssh: ['username'],
};

const SAFE_FIELD_NAME = /^[A-Za-z0-9_]{1,64}$/;

type ProviderSettingsRow = { config: unknown; has_credentials: boolean; updated_at: unknown };

const PROVIDER_ROW_PREDICATE = 'user_id = $1 AND provider = $2';
const PROVIDER_ROW_RETURNING =
  'RETURNING config, (encrypted_credentials IS NOT NULL) AS has_credentials, updated_at';

/** Decrypts the stored blob and overlays the new secret keys on it. Throws on an unreadable blob. */
function mergeStoredSecrets(
  storedBlob: string | null | undefined,
  secretPart: Record<string, unknown>
): string {
  const encryption = getEncryptionService();
  let stored: Record<string, unknown> = {};
  if (storedBlob !== null && storedBlob !== undefined && storedBlob !== '') {
    const decrypted: unknown = encryption.decryptCredential(storedBlob);
    if (decrypted === null || typeof decrypted !== 'object' || Array.isArray(decrypted)) {
      throw new Error('Stored discovery provider credentials are not an object');
    }
    stored = decrypted as Record<string, unknown>;
  }
  return encryption.encryptCredential({ ...stored, ...secretPart });
}

function isDiscoveryProvider(provider: string | undefined): provider is DiscoveryProvider {
  return DISCOVERY_PROVIDERS.includes(provider as DiscoveryProvider);
}

function refuseProvider(res: Response, provider: string | undefined): void {
  res.status(400).json({
    success: false,
    error: 'Bad Request',
    message: `Unsupported discovery provider '${provider}'. Expected one of: ${DISCOVERY_PROVIDERS.join(', ')}`,
  });
}

export class SettingsController {
  /**
   * GET /api/v1/settings -- the caller's own general settings; `{}` when none are stored.
   */
  async getGeneralSettings(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?._userId ?? '';
      if (userId === '') {
        res.status(401).json({ success: false, error: 'Unauthorized', message: 'Authentication required' });
        return;
      }

      const result = await getPostgresClient().query(
        'SELECT general_settings FROM user_settings WHERE user_id = $1',
        [userId]
      );

      res.json({ success: true, data: result.rows[0]?.general_settings ?? {} });
    } catch (error) {
      logger.error('Failed to read general settings', { error: errorLogFields(error) });
      res.status(500).json({
        success: false,
        error: 'Failed to Read Settings',
        message: 'Internal error',
      });
    }
  }

  /**
   * GET /api/v1/settings/discovery/:provider
   *
   * The caller's own non-secret fields (PROVIDER_CONFIG_FIELDS only) and whether
   * a secret is stored. The ciphertext is never selected.
   */
  async getDiscoveryProviderSettings(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?._userId ?? '';
      if (userId === '') {
        res.status(401).json({ success: false, error: 'Unauthorized', message: 'Authentication required' });
        return;
      }

      const provider = req.params['provider'];
      if (!isDiscoveryProvider(provider)) {
        refuseProvider(res, provider);
        return;
      }

      const result = await getPostgresClient().query(
        `SELECT config, (encrypted_credentials IS NOT NULL) AS has_credentials
         FROM discovery_provider_settings
         WHERE ${PROVIDER_ROW_PREDICATE}`,
        [userId, provider]
      );
      const row = result.rows[0] as { config: Record<string, unknown>; has_credentials: boolean } | undefined;
      const config = Object.fromEntries(
        Object.entries(row?.config ?? {}).filter(([key]) => PROVIDER_CONFIG_FIELDS[provider].includes(key))
      );

      res.json({ success: true, data: { provider, config, has_credentials: row?.has_credentials ?? false } });
    } catch (error) {
      logger.error('Failed to read discovery provider settings', { error: errorLogFields(error), provider: req.params['provider'] });
      res.status(500).json({
        success: false,
        error: 'Failed to Read Provider Settings',
        message: 'Internal error',
      });
    }
  }

  /**
   * PUT /api/v1/settings
   */
  async updateGeneralSettings(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!req.user?._userId) {
        res.status(401).json({ success: false, error: 'Unauthorized', message: 'Authentication required' });
        return;
      }

      const settings = req.body as Record<string, unknown>;
      const pgClient = getPostgresClient();
      const result = await pgClient.query(
        `INSERT INTO user_settings (user_id, general_settings, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (user_id) DO UPDATE
         SET general_settings = $2::jsonb, updated_at = NOW()
         RETURNING general_settings`,
        [req.user._userId, JSON.stringify(settings)]
      );

      res.json({
        success: true,
        data: result.rows[0].general_settings,
        message: 'Settings saved successfully',
      });
    } catch (error) {
      logger.error('Failed to save general settings', { error: errorLogFields(error) });
      res.status(500).json({
        success: false,
        error: 'Failed to Save Settings',
        message: 'Internal error',
      });
    }
  }

  /**
   * PUT /api/v1/settings/notifications
   */
  async updateNotificationSettings(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!req.user?._userId) {
        res.status(401).json({ success: false, error: 'Unauthorized', message: 'Authentication required' });
        return;
      }

      const settings = req.body as Record<string, unknown>;
      const pgClient = getPostgresClient();
      const result = await pgClient.query(
        `INSERT INTO user_settings (user_id, notification_settings, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (user_id) DO UPDATE
         SET notification_settings = $2::jsonb, updated_at = NOW()
         RETURNING notification_settings`,
        [req.user._userId, JSON.stringify(settings)]
      );

      res.json({
        success: true,
        data: result.rows[0].notification_settings,
        message: 'Notification settings saved successfully',
      });
    } catch (error) {
      logger.error('Failed to save notification settings', { error: errorLogFields(error) });
      res.status(500).json({
        success: false,
        error: 'Failed to Save Notification Settings',
        message: 'Internal error',
      });
    }
  }

  /**
   * GET /api/v1/settings/database (admin only -- enforced by route middleware)
   *
   * Reports live connectivity + safe config presence (host/port/database
   * name/version) for each backing store. Never reads or returns
   * passwords/secrets.
   */
  async getDatabaseStatus(_req: AuthenticatedRequest, res: Response): Promise<void> {
    const databases: DatabaseStatusEntry[] = [];

    try {
      const neo4jClient = getNeo4jClient();
      const session = neo4jClient.getSession();
      let version: string | undefined;
      try {
        const result = await session.run(
          `CALL dbms.components() YIELD name, versions WHERE name = 'Neo4j Kernel' RETURN versions[0] AS version`
        );
        version = result.records[0]?.get('version');
      } finally {
        await session.close();
      }
      databases.push({
        name: 'Neo4j',
        type: 'neo4j',
        status: 'connected',
        details: { uri: process.env['NEO4J_URI'] || 'bolt://localhost:7687', version },
      });
    } catch (error) {
      logger.error('Neo4j database status check failed', { error: errorLogFields(error) });
      databases.push({
        name: 'Neo4j',
        type: 'neo4j',
        status: 'error',
        details: { uri: process.env['NEO4J_URI'] || 'bolt://localhost:7687' },
      });
    }

    try {
      const pgClient = getPostgresClient();
      const result = await pgClient.query('SHOW server_version');
      databases.push({
        name: 'PostgreSQL',
        type: 'postgresql',
        status: 'connected',
        details: {
          host: process.env['POSTGRES_HOST'] || 'localhost',
          port: parseInt(process.env['POSTGRES_PORT'] || '5432', 10),
          database: process.env['POSTGRES_DB'] || 'cmdb_datamart',
          version: result.rows[0]?.server_version,
        },
      });
    } catch (error) {
      logger.error('PostgreSQL database status check failed', { error: errorLogFields(error) });
      databases.push({
        name: 'PostgreSQL',
        type: 'postgresql',
        status: 'error',
        details: {
          host: process.env['POSTGRES_HOST'] || 'localhost',
          port: parseInt(process.env['POSTGRES_PORT'] || '5432', 10),
          database: process.env['POSTGRES_DB'] || 'cmdb_datamart',
        },
      });
    }

    try {
      const redisClient = getRedisClient();
      const info = await redisClient.getConnection().info('server');
      const version = info.match(/redis_version:([^\r\n]+)/)?.[1];
      databases.push({
        name: 'Redis',
        type: 'redis',
        status: 'connected',
        details: {
          host: process.env['REDIS_HOST'] || 'localhost',
          port: parseInt(process.env['REDIS_PORT'] || '6379', 10),
          version,
        },
      });
    } catch (error) {
      logger.error('Redis database status check failed', { error: errorLogFields(error) });
      databases.push({
        name: 'Redis',
        type: 'redis',
        status: 'error',
        details: {
          host: process.env['REDIS_HOST'] || 'localhost',
          port: parseInt(process.env['REDIS_PORT'] || '6379', 10),
        },
      });
    }

    // Intentionally not { success, data } -- matches DatabaseSettings.tsx's
    // `response.data.databases` read.
    res.json({ databases });
  }

  /**
   * PUT /api/v1/settings/discovery/:provider
   *
   * Splits the incoming credentials object into non-secret config (stored
   * as plain JSONB) and secret fields (AES-256-GCM encrypted via
   * @cmdb/common's EncryptionService and stored only as ciphertext).
   * Blank/omitted secret fields leave any previously-saved secret intact
   * rather than clearing it: new secret keys are overlaid on the decrypted
   * stored blob under a row lock and the merged object is re-encrypted.
   * A credentials key on neither the secret nor the config list for the
   * provider is refused with 400 before anything is stored.
   */
  async updateDiscoveryProviderSettings(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!req.user?._userId) {
        res.status(401).json({ success: false, error: 'Unauthorized', message: 'Authentication required' });
        return;
      }

      const provider = req.params['provider'];
      if (!isDiscoveryProvider(provider)) {
        refuseProvider(res, provider);
        return;
      }

      const credentials = req.body?.credentials;
      if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
        res.status(400).json({
          success: false,
          error: 'Bad Request',
          message: 'Request body must include a credentials object',
        });
        return;
      }

      const secretFields = PROVIDER_SECRET_FIELDS[provider];
      const configFields = PROVIDER_CONFIG_FIELDS[provider];
      const secretPart: Record<string, unknown> = {};
      const configPart: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(credentials as Record<string, unknown>)) {
        if (secretFields.includes(key)) {
          if (value !== undefined && value !== null && value !== '') {
            secretPart[key] = value;
          }
        } else if (configFields.includes(key)) {
          configPart[key] = value;
        } else {
          // Only the field name is ever echoed, and only when it is a short identifier.
          res.status(400).json({
            success: false,
            error: 'Bad Request',
            message: SAFE_FIELD_NAME.test(key)
              ? `Unsupported credential field '${key}' for provider '${provider}'`
              : 'Unsupported credential field',
          });
          return;
        }
      }

      const pgClient = getPostgresClient();
      const userId = req.user._userId;
      const params = [userId, provider, JSON.stringify(configPart)];
      let row: ProviderSettingsRow | undefined;
      if (Object.keys(secretPart).length === 0) {
        // Nothing to merge: one atomic statement; COALESCE keeps the stored blob.
        const result = await pgClient.query(
          `INSERT INTO discovery_provider_settings (user_id, provider, config, encrypted_credentials, updated_at)
           VALUES ($1, $2, $3::jsonb, $4, NOW())
           ON CONFLICT (user_id, provider) DO UPDATE
           SET config = discovery_provider_settings.config || $3::jsonb,
               encrypted_credentials = COALESCE($4, discovery_provider_settings.encrypted_credentials),
               updated_at = NOW()
           ${PROVIDER_ROW_RETURNING}`,
          [...params, null]
        );
        row = result.rows[0];
      } else {
        // Read-modify-write of the encrypted blob: serialize per (user, provider).
        // The row is created first so FOR UPDATE has something to lock on a first save;
        // a failure below rolls the transaction back and that empty row with it.
        row = await pgClient.transaction(async (client) => {
          await client.query(
            `INSERT INTO discovery_provider_settings (user_id, provider, config, encrypted_credentials, updated_at)
             VALUES ($1, $2, '{}'::jsonb, NULL, NOW())
             ON CONFLICT (user_id, provider) DO NOTHING`,
            [userId, provider]
          );
          const locked = await client.query(
            `SELECT encrypted_credentials FROM discovery_provider_settings
             WHERE ${PROVIDER_ROW_PREDICATE} FOR UPDATE`,
            [userId, provider]
          );
          if (locked.rows.length === 0) {
            throw new Error('Discovery provider settings row vanished while locked');
          }
          const storedBlob = (locked.rows[0] as { encrypted_credentials: string | null }).encrypted_credentials;
          const merged = mergeStoredSecrets(storedBlob, secretPart);
          const updated = await client.query(
            `UPDATE discovery_provider_settings
             SET config = discovery_provider_settings.config || $3::jsonb, encrypted_credentials = $4, updated_at = NOW()
             WHERE ${PROVIDER_ROW_PREDICATE}
             ${PROVIDER_ROW_RETURNING}`,
            [...params, merged]
          );
          return updated.rows[0] as ProviderSettingsRow | undefined;
        });
      }
      if (row === undefined) {
        throw new Error('Discovery provider settings write returned no row');
      }
      res.json({
        success: true,
        data: {
          provider,
          config: row.config,
          hasCredentials: row.has_credentials,
          updatedAt: row.updated_at,
        },
        message: 'Discovery provider settings saved successfully',
      });
    } catch (error) {
      logger.error('Failed to save discovery provider settings', { error: errorLogFields(error), provider: req.params['provider'] });
      res.status(500).json({
        success: false,
        error: 'Failed to Save Provider Settings',
        message: 'Internal error',
      });
    }
  }

  /**
   * POST /api/v1/discovery/test-connection
   */
  async testDiscoveryConnection(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!req.user?._userId) {
        res.status(401).json({ success: false, error: 'Unauthorized', message: 'Authentication required' });
        return;
      }

      const { provider, credentials } = (req.body || {}) as { provider?: string; credentials?: unknown };
      if (!provider || !DISCOVERY_PROVIDERS.includes(provider as DiscoveryProvider)) {
        res.status(400).json({
          success: false,
          error: 'Bad Request',
          message: `provider must be one of: ${DISCOVERY_PROVIDERS.join(', ')}`,
        });
        return;
      }
      if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
        res.status(400).json({ success: false, error: 'Bad Request', message: 'A credentials object is required' });
        return;
      }

      const result = await testDiscoveryProviderConnection(provider, credentials as Record<string, unknown>);
      if (result.success) {
        res.json({ success: true, message: result.message, details: result.details });
      } else {
        res.status(400).json({ success: false, error: 'Connection Test Failed', message: result.message });
      }
    } catch (error) {
      logger.error('Discovery connection test failed unexpectedly', { error: errorLogFields(error) });
      res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Internal error',
      });
    }
  }
}
