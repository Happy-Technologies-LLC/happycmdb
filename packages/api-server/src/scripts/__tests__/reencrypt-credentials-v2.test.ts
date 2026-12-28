// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3448 (b): the legacy -> v2 envelope re-encryption script runs against PGlite (a scratch database, never a shared
 * one) with the production `credentials` updated_at trigger. Legacy envelopes are built from node:crypto, not from
 * EncryptionService (which only writes v2). Every plaintext, token, user id and the key carry the REENCSENTINEL marker.
 */

import { fork } from 'child_process';
import { createCipheriv, pbkdf2Sync, randomBytes } from 'crypto';
import { Console } from 'console';
import { readFileSync } from 'fs';
import { join } from 'path';
import { inspect } from 'util';

import { EncryptionService, getEncryptionService, type EncryptedData } from '../../../../common/src/services/encryption.service';
import { logger } from '../../../../common/src/utils/logger';
import { openConnection, sealConnection } from '../../../../common/src/security/connector-secrets';
import { getCmdbSecretCipher } from '../../../../database/src/oauth/cipher';
import { classifyValue, main, type SqlClient, type Summary } from '../reencrypt-credentials-v2';

const host = fork(join(__dirname, '../../rest/routes/__tests__/fixtures/pglite-host.cjs'), [], { serialization: 'advanced' });
let nextId = 0;
const pending = new Map<number, { resolve: (rows: unknown[]) => void; reject: (e: Error) => void }>();
host.on('message', ({ id, rows, error }: { id: number; rows: unknown[]; error?: string }) => {
  const p = pending.get(id)!;
  pending.delete(id);
  if (error === undefined) p.resolve(rows);
  else p.reject(new Error(error));
});
function send(op: 'exec' | 'query', sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> {
  const id = nextId++;
  const { promise, resolve, reject } = Promise.withResolvers<unknown[]>();
  pending.set(id, { resolve, reject });
  host.send({ id, op, sql, params });
  return promise as Promise<Array<Record<string, unknown>>>;
}

interface Hooks {
  before?: (sql: string, params: unknown[]) => Promise<void>;
  after?: (sql: string, params: unknown[]) => void;
}
const queries: string[] = [];
let hooks: Hooks = {};
const client: SqlClient = {
  async query(sql, params = []) {
    queries.push(sql);
    await hooks.before?.(sql, params);
    const rows = await send('query', sql, params);
    hooks.after?.(sql, params);
    return { rows };
  },
  async close() {},
  async transaction(work) {
    await this.query('BEGIN');
    try {
      const result = await work(this);
      await this.query('COMMIT');
      return result;
    } catch (error) {
      await this.query('ROLLBACK');
      throw error;
    }
  },
};

const KEY = 'test-reencsentinel-key-0123456789abcdef';
const OTHER_KEY = 'test-reencsentinel-other-key-0123456789';
const ENV = { CMDB_REENCRYPT_POSTGRES_HOST: '127.0.0.1', CMDB_REENCRYPT_POSTGRES_PORT: '5432', CMDB_REENCRYPT_POSTGRES_DB: 'd', CMDB_REENCRYPT_POSTGRES_USER: 'u', CMDB_REENCRYPT_POSTGRES_PASSWORD: 'test-reencsentinel-dbpw', CREDENTIAL_ENCRYPTION_KEY: KEY };
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const USER = 'test-reencsentinel-user';
const OLD = '2020-01-01T00:00:00Z';

// A pre-v2 envelope straight from node:crypto: fixed-salt PBKDF2 key, no `v`, no `salt`.
function legacyEnvelope(plaintext: string, key = KEY): EncryptedData {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', pbkdf2Sync(key, 'happycmdb-cmdb-encryption-salt', 100000, 32, 'sha256'), iv);
  const encryptedData = cipher.update(plaintext, 'utf8', 'base64') + cipher.final('base64');
  return { iv: iv.toString('base64'), encryptedData, authTag: cipher.getAuthTag().toString('base64') };
}
const b64 = (envelope: object) => Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64');
const unb64 = (text: string) => JSON.parse(Buffer.from(text, 'base64').toString('utf8')) as EncryptedData;
const v2 = (plaintext: string) => new EncryptionService(KEY).encrypt(plaintext);
const service = new EncryptionService(KEY);

const pw = (n: number) => JSON.stringify({ username: USER, password: `test-reencsentinel-pw-${n}` });
const bundle = (n: number) => `test-reencsentinel-bundle-${n}`;
const oauth = (ciphertext: unknown) => ({ provider: 'test-provider', bundle_ciphertext: ciphertext, updated_at: '2020-02-02T00:00:00.000Z' });
const tamper = (envelope: EncryptedData): EncryptedData => ({ ...envelope, authTag: 'AAAAAAAAAAAAAAAAAAAAAA==' });

const insertCredential = (n: number, credentials: unknown, oauthMetadata: unknown = null) => send('query',
  'INSERT INTO credentials (id, credentials, oauth_metadata, updated_at) VALUES ($1, $2::jsonb, $3::jsonb, $4)',
  [uuid(n), JSON.stringify(credentials), oauthMetadata === null ? null : JSON.stringify(oauthMetadata), OLD]);
const insertSetting = (n: number, text: string | null) => send('query',
  'INSERT INTO discovery_provider_settings (id, user_id, provider, encrypted_credentials, updated_at) VALUES ($1, $2, $3, $4, $5)', [uuid(n), USER, 'ssh', text, OLD]);
/** Baseline: two legacy rows in each of stores 1 and 2, one legacy OAuth bundle (store 3). */
async function seedBaseline() {
  await insertCredential(1, legacyEnvelope(pw(1)), oauth(b64(legacyEnvelope(bundle(1)))));
  await insertCredential(2, legacyEnvelope(pw(2)));
  await insertSetting(1, b64(legacyEnvelope(pw(3))));
  await insertSetting(2, b64(legacyEnvelope(pw(4))));
}
// Stored bytes (jsonb as text) and a bumped flag of every row.
const snapshot = async () => ({
  credentials: await send('query', `SELECT id, credentials::text AS c, oauth_metadata::text AS o, updated_at::text AS u, updated_at > '${OLD}' AS bumped FROM credentials ORDER BY id`),
  settings: await send('query', `SELECT id, encrypted_credentials AS e, updated_at::text AS u, updated_at > '${OLD}' AS bumped FROM discovery_provider_settings ORDER BY id`),
});
const credentialRow = async (n: number) => (await send('query', 'SELECT credentials, oauth_metadata, updated_at > $2 AS bumped FROM credentials WHERE id = $1', [uuid(n), OLD]))[0]!;

async function run(argv: string[] = [], env: NodeJS.ProcessEnv = ENV, open = jest.fn((_config: unknown) => client)) {
  const [out, err]: string[][] = [[], []];
  queries.length = 0;
  const code = await main(argv, env, { stdout: line => out.push(line), stderr: line => err.push(line) }, open);
  const stdout = out.join('\n');
  return { code, stdout, stderr: err.join('\n'), open, summary: stdout === '' ? undefined : JSON.parse(stdout) as Summary };
}

/** Spies on the lowest in-process sinks: the console on the process streams and every logger transport. */
function spyOutputs(): () => string {
  expect(logger.transports.length).toBeGreaterThan(0);
  const [jestConsole, level] = [global.console, logger.level];
  global.console = new Console(process.stdout, process.stderr);
  logger.level = 'silly';
  const spies: jest.SpyInstance[] = [jest.spyOn(process.stdout, 'write'), jest.spyOn(process.stderr, 'write'),
    ...logger.transports.map(transport => jest.spyOn(transport as unknown as { log: () => void }, 'log'))];
  return () => {
    [global.console, logger.level] = [jestConsole, level];
    const seen = spies.flatMap(spy => spy.mock.calls).map(call => inspect(call, { depth: 8 })).join('\n');
    spies.forEach(spy => spy.mockRestore());
    return seen;
  };
}

beforeAll(async () => {
  await send('exec', `
    CREATE TABLE credentials (id uuid PRIMARY KEY, credentials jsonb NOT NULL, oauth_metadata jsonb, updated_at timestamptz);
    CREATE TABLE discovery_provider_settings (id uuid PRIMARY KEY, user_id text, provider text, encrypted_credentials text, updated_at timestamptz);
    CREATE OR REPLACE FUNCTION update_credentials_updated_at()
    RETURNS TRIGGER AS $$
    BEGIN
      NEW.updated_at = NOW();
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER trigger_update_credentials_updated_at
      BEFORE UPDATE ON credentials
      FOR EACH ROW
      EXECUTE FUNCTION update_credentials_updated_at();`);
});
beforeEach(async () => {
  hooks = {};
  await send('exec', 'DELETE FROM credentials; DELETE FROM discovery_provider_settings');
});
afterAll(() => {
  host.kill();
});

describe('apply', () => {
  it('converts a legacy value in each store to v2 that decrypts to the same plaintext', async () => {
    await seedBaseline();
    const before = await snapshot();
    const { code, summary } = await run(['--apply']);
    expect(code).toBe(0);
    expect(summary).toEqual({
      mode: 'apply',
      stores: {
        credentials: { scanned: 2, already_v2: 0, empty: 0, pending: 0, migrated: 2, failed: 0 },
        discovery_provider_settings: { scanned: 2, already_v2: 0, empty: 0, pending: 0, migrated: 2, failed: 0 },
        oauth_bundle: { scanned: 1, already_v2: 0, empty: 0, pending: 0, migrated: 1, failed: 0 },
      },
      failures: [],
    });

    // Store 1: JSONB envelope.
    for (const [n, plaintext] of [[1, pw(1)], [2, pw(2)]] as const) {
      const row = await credentialRow(n);
      const envelope = row['credentials'] as EncryptedData;
      expect(envelope.v).toBe(2);
      expect(Buffer.from(envelope.salt!, 'base64')).toHaveLength(16);
      expect(service.decrypt(envelope)).toBe(plaintext);
      expect(row['bumped']).toBe(true); // the existing credentials trigger, not the script
    }
    // Store 2: base64 of the JSON envelope; updated_at is not touched (no trigger on this table).
    const after = await snapshot();
    for (const [index, plaintext] of [pw(3), pw(4)].entries()) {
      const envelope = unb64(after.settings[index]!['e'] as string);
      expect(envelope.v).toBe(2);
      expect(Buffer.from(envelope.salt!, 'base64')).toHaveLength(16);
      expect(service.decrypt(envelope)).toBe(plaintext);
      expect(after.settings[index]!['u']).toBe(before.settings[index]!['u']);
      expect(after.settings[index]!['bumped']).toBe(false);
    }
    // Store 3: only bundle_ciphertext changed, and the app's own cipher reads it.
    const metadata = (await credentialRow(1))['oauth_metadata'] as ReturnType<typeof oauth>;
    expect(metadata.provider).toBe('test-provider');
    expect(metadata.updated_at).toBe('2020-02-02T00:00:00.000Z');
    expect(unb64(metadata.bundle_ciphertext as string).v).toBe(2);
    getEncryptionService(KEY);
    expect(getCmdbSecretCipher().decrypt(metadata.bundle_ciphertext as string)).toBe(bundle(1));
    expect((await credentialRow(2))['oauth_metadata']).toBeNull();
  });

  it('a second run changes no stored byte and no updated_at', async () => {
    await seedBaseline();
    const first = await run(['--apply']);
    const afterFirst = await snapshot();
    const second = await run(['--apply']);
    expect(await snapshot()).toEqual(afterFirst);
    expect(second.code).toBe(0);
    for (const store of ['credentials', 'discovery_provider_settings', 'oauth_bundle'] as const) {
      expect(second.summary!.stores[store].migrated).toBe(0);
      expect(second.summary!.stores[store].already_v2).toBe(first.summary!.stores[store].migrated);
    }
    expect(queries.some(sql => /^UPDATE/.test(sql))).toBe(false);
  });

  it('leaves v2, NULL and empty-bundle rows byte-identical', async () => {
    await seedBaseline();
    await insertCredential(3, v2(pw(5)), oauth(b64(v2(bundle(3)))));
    await insertCredential(4, v2(pw(6)), oauth(''));
    await insertCredential(5, v2(pw(7)), { provider: 'test-provider', updated_at: '2020-02-02T00:00:00.000Z' });
    await insertSetting(3, b64(v2(pw(8))));
    await insertSetting(4, null);
    const before = await snapshot();
    const { code, summary } = await run(['--apply']);
    const after = await snapshot();
    expect(code).toBe(0);
    for (const index of [2, 3, 4]) expect(after.credentials[index]).toEqual(before.credentials[index]);
    expect(after.settings[2]).toEqual(before.settings[2]);
    expect(after.settings[3]).toEqual(before.settings[3]);
    expect(summary!.stores.credentials).toMatchObject({ scanned: 5, already_v2: 3, migrated: 2 });
    expect(summary!.stores.discovery_provider_settings).toMatchObject({ scanned: 3, already_v2: 1, migrated: 2 }); // the NULL row is not listed
    expect(summary!.stores.oauth_bundle).toMatchObject({ scanned: 4, already_v2: 1, empty: 2, migrated: 1 }); // the NULL oauth_metadata row is not listed
  });
});

describe('dry run', () => {
  it('writes nothing and issues no write statement', async () => {
    await seedBaseline();
    const before = await snapshot();
    const { code, summary } = await run();
    expect(code).toBe(0);
    expect(await snapshot()).toEqual(before);
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.filter(sql => /UPDATE|BEGIN|COMMIT/i.test(sql))).toEqual([]);
    expect(summary).toMatchObject({
      mode: 'dry-run',
      stores: {
        credentials: { scanned: 2, pending: 2, migrated: 0, failed: 0 },
        discovery_provider_settings: { scanned: 2, pending: 2, migrated: 0, failed: 0 },
        oauth_bundle: { scanned: 1, pending: 1, migrated: 0, failed: 0 },
      },
    });
  });
});

describe('unreadable rows', () => {
  async function seedCorrupt() {
    await insertCredential(1, legacyEnvelope(pw(1)));
    await insertCredential(2, tamper(legacyEnvelope(pw(2))));
    await insertCredential(3, { username: USER, password: 'test-reencsentinel-plain' });
    await insertCredential(4, v2(pw(4)), oauth(b64(legacyEnvelope(bundle(4), OTHER_KEY))));
    await insertCredential(5, v2(pw(5)), oauth(b64(legacyEnvelope(bundle(5)))));
    await insertSetting(1, b64(legacyEnvelope(pw(6))));
    await insertSetting(2, 'test-reencsentinel not base64 !!');
    await insertSetting(3, b64(legacyEnvelope(pw(7))));
  }
  const FAILURES = [
    { store: 'credentials', id: uuid(2), reason: 'decrypt_failed' },
    { store: 'credentials', id: uuid(3), reason: 'undecodable' },
    { store: 'discovery_provider_settings', id: uuid(2), reason: 'undecodable' },
    { store: 'oauth_bundle', id: uuid(4), reason: 'decrypt_failed' },
  ];

  it.each([['apply', ['--apply'], 'migrated'], ['dry run', [], 'pending']] as const)('%s: lists them by id and reason, leaves them unchanged, still handles the others', async (_name, argv, good) => {
    await seedCorrupt();
    const before = await snapshot();
    const { code, summary, stdout } = await run([...argv]);
    const after = await snapshot();
    expect(code).toBe(1);
    expect(summary!.failures).toEqual(FAILURES);
    expect(summary!.stores.credentials).toMatchObject({ scanned: 5, already_v2: 2, failed: 2, [good]: 1 });
    expect(summary!.stores.discovery_provider_settings).toMatchObject({ scanned: 3, failed: 1, [good]: 2 });
    expect(summary!.stores.oauth_bundle).toMatchObject({ scanned: 2, failed: 1, [good]: 1 });
    expect(JSON.parse(stdout)).toEqual(summary);
    // Rows 2, 3 and 4 of credentials and row 2 of the settings: byte-identical, updated_at included.
    for (const index of [1, 2, 3]) expect(after.credentials[index]).toEqual(before.credentials[index]);
    expect(after.settings[1]).toEqual(before.settings[1]);
    if (good === 'migrated') {
      expect(after.credentials[0]!['c']).not.toBe(before.credentials[0]!['c']);
      expect(after.credentials[4]!['o']).not.toBe(before.credentials[4]!['o']);
      expect(after.settings[0]!['e']).not.toBe(before.settings[0]!['e']);
      expect(after.settings[2]!['e']).not.toBe(before.settings[2]!['e']);
    } else {
      expect(after).toEqual(before);
    }
  });

  it('rolls back only the failing row when its write throws', async () => {
    await seedBaseline();
    const before = await snapshot();
    // The UPDATE really runs, then throws: the row transaction must roll it back.
    hooks.after = (sql, params) => {
      if (sql.startsWith('UPDATE credentials SET credentials') && params[0] === uuid(1)) throw new Error('test-reencsentinel simulated write failure');
    };
    const { code, summary } = await run(['--apply']);
    const after = await snapshot();
    expect(code).toBe(1);
    expect(summary!.failures).toEqual([{ store: 'credentials', id: uuid(1), reason: 'write_failed' }]);
    expect(summary!.stores.credentials).toMatchObject({ scanned: 2, migrated: 1, failed: 1 });
    expect(JSON.parse(after.credentials[0]!['c'] as string)).toEqual(JSON.parse(before.credentials[0]!['c'] as string)); // row 1's credentials, unchanged
    expect(service.decrypt(JSON.parse(after.credentials[1]!['c'] as string))).toBe(pw(2));
    expect(JSON.parse(after.credentials[1]!['c'] as string).v).toBe(2);
    // The OAuth bundle of the same row is its own transaction and still migrated; so were the settings.
    expect(summary!.stores.oauth_bundle.migrated).toBe(1);
    expect(summary!.stores.discovery_provider_settings.migrated).toBe(2);
  });

  it('does not rewrite a row that became v2 between the listing and its locked read', async () => {
    await seedBaseline();
    const concurrent = v2(pw(2));
    let swapped = false;
    hooks.before = async (sql, params) => {
      if (!swapped && sql.includes('FROM credentials WHERE id = $1 FOR UPDATE') && sql.startsWith('SELECT credentials') && params[0] === uuid(2)) {
        swapped = true;
        await send('query', 'UPDATE credentials SET credentials = $2::jsonb WHERE id = $1', [uuid(2), JSON.stringify(concurrent)]);
      }
    };
    const { code, summary } = await run(['--apply']);
    expect(swapped).toBe(true);
    expect(code).toBe(0);
    expect(summary!.stores.credentials).toMatchObject({ scanned: 2, already_v2: 1, migrated: 1 });
    expect((await credentialRow(2))['credentials']).toEqual(concurrent);
    expect(queries.some(sql => sql.startsWith('UPDATE credentials SET credentials') )).toBe(true); // row 1 only
  });
});

describe('output hygiene', () => {
  it('never prints a plaintext, ciphertext, key or user id', async () => {
    await seedBaseline();
    await insertCredential(3, tamper(legacyEnvelope(pw(9))));
    await insertSetting(3, 'test-reencsentinel not base64 !!');
    const envelopes: EncryptedData[] = [];
    const collect = async () => {
      const { credentials, settings } = await snapshot();
      for (const row of credentials) {
        envelopes.push(JSON.parse(row['c'] as string));
        if (row['o'] !== null && JSON.parse(row['o'] as string).bundle_ciphertext) envelopes.push(unb64(JSON.parse(row['o'] as string).bundle_ciphertext));
      }
      for (const row of settings) if (/^[A-Za-z0-9+/=]+$/.test(row['e'] as string)) envelopes.push(unb64(row['e'] as string));
    };
    await collect();
    const finish = spyOutputs();
    const streams: string[] = [];
    for (const argv of [[], ['--apply'], ['--apply']]) {
      const { stdout, stderr, code } = await run(argv);
      streams.push(stdout, stderr);
      expect(code).toBe(1); // the tampered and non-base64 rows fail in every run
    }
    const seen = [finish(), ...streams].join('\n');
    await collect(); // also the ciphertext the script wrote
    expect(seen).toContain(uuid(3)); // the failing ids are reported, so the haystack is not vacuous
    expect(seen.toLowerCase()).not.toContain('reencsentinel');
    for (const envelope of envelopes) {
      for (const value of [envelope.iv, envelope.encryptedData, envelope.authTag, envelope.salt]) {
        if (value !== undefined && value.length >= 8) expect(seen).not.toContain(value);
      }
    }
    expect(seen).not.toContain(KEY);
  });
});

describe('refusals', () => {
  it.each([
    ['no key', [], { ...ENV, CREDENTIAL_ENCRYPTION_KEY: undefined }],
    ['a 31-character key', [], { ...ENV, CREDENTIAL_ENCRYPTION_KEY: KEY.slice(0, 31) }],
    ['an unknown argument', ['--key=test-reencsentinel-arg'], ENV],
    ['two arguments', ['--apply', '--apply'], ENV],
    ['a missing connection setting', ['--apply'], { ...ENV, CMDB_REENCRYPT_POSTGRES_DB: undefined }],
  ] as const)('%s exits 2 before connecting and echoes nothing', async (_name, argv, env) => {
    const { code, stderr, stdout, open } = await run([...argv], env as NodeJS.ProcessEnv);
    expect(code).toBe(2);
    expect(open).not.toHaveBeenCalled();
    expect(stdout).toBe('');
    expect(stderr).not.toContain('test-reencsentinel');
    expect(stderr).not.toContain('--key');
  });
});

describe('classifyValue', () => {
  const legacy = legacyEnvelope('test-reencsentinel-x');
  it.each([
    ['credentials', legacy, 'legacy'],
    ['credentials', v2('test-reencsentinel-x'), 'already_v2'],
    ['credentials', { ...v2('test-reencsentinel-x'), v: 3 }, 'failed'],
    ['credentials', [legacy], 'failed'],
    ['credentials', 'test-reencsentinel-text', 'failed'],
    ['discovery_provider_settings', b64(legacy), 'legacy'],
    ['discovery_provider_settings', b64(v2('test-reencsentinel-x')), 'already_v2'],
    ['discovery_provider_settings', null, 'empty'],
    ['discovery_provider_settings', b64([legacy]), 'failed'],
    ['oauth_bundle', oauth(b64(legacy)), 'legacy'],
    ['oauth_bundle', oauth(b64(v2('test-reencsentinel-x'))), 'already_v2'],
    ['oauth_bundle', oauth(''), 'empty'],
    ['oauth_bundle', { provider: 'test-provider' }, 'empty'],
    ['oauth_bundle', oauth(42), 'failed'],
    ['oauth_bundle', oauth('test-reencsentinel not base64'), 'failed'],
    ['oauth_bundle', 'test-reencsentinel-text', 'failed'],
  ] as const)('%s %#', (store, value, kind) => {
    expect(classifyValue(store, value).kind).toBe(kind);
  });
});

describe('connector connection secrets', () => {
  const SCHEMA = { properties: { endpoint: { type: 'string' }, api_token: { type: 'string', sensitive: true } } };
  const connection = (n: number) => ({ endpoint: `https://fake-host-${n}.test`,
    api_token: `test-reencsentinel-token-${n}`, undeclared: `test-reencsentinel-extra-${n}` });
  const insertConnector = (n: number, value: unknown, sealed: ReturnType<typeof sealConnection> | null = null) => send('query',
    `INSERT INTO connector_configurations
       (id, name, connector_type, connection, connection_secrets, connection_secrets_bytes, connection_secrets_nodes)
     VALUES ($1, $2, 'test', $3::jsonb, $4, $5, $6)`,
    [uuid(n), `config-${n}`, JSON.stringify(value), sealed?.secrets ?? null, sealed?.secretsBytes ?? 0, sealed?.secretsNodes ?? 0]);
  const stored = () => send('query', `SELECT connection, connection_secrets, connection_secrets_bytes,
    connection_secrets_nodes, xmin::text AS version FROM connector_configurations ORDER BY id`);
  const opened = (row: Record<string, unknown>) =>
    openConnection(row['connection'], row['connection_secrets'] as string | null, service);
  const values = (rows: Array<Record<string, unknown>>) => rows.map(({ version: _version, ...row }) => row);

  beforeAll(async () => {
    const migrations = join(__dirname, '../../../../database/src/postgres/migrations');
    const migration = (name: string) => readFileSync(join(migrations, name), 'utf8');
    const ddl = ['installed_connectors', 'connector_configurations', 'connector_run_history'].map(table =>
      migration('001_complete_schema.sql').match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`))![0]);
    await send('exec', `${ddl.join('\n')}
      CREATE UNIQUE INDEX idx_connector_configs_name ON connector_configurations(name);`);
    for (const name of ['018_connector_organization_scope.sql', '022_connector_jsonb_merge.sql',
      '023_connector_json_result_budget.sql', '064_connector_connection_secrets.sql']) {
      await send('exec', migration(name));
    }
    await send('query', `INSERT INTO installed_connectors
      (connector_type, category, name, installed_version, install_path, metadata, configuration_schema)
      VALUES ('test', 'connector', 'Test', '1.0', '/unused', '{}', $1::jsonb)`, [JSON.stringify(SCHEMA)]);
  }, 30000);
  beforeEach(async () => { await send('exec', 'DELETE FROM connector_configurations'); });

  it('backfill encrypts the secret fields, a second run changes nothing and rollback restores the stored values', async () => {
    await insertConnector(1, connection(1));
    await insertConnector(2, connection(2));
    await insertConnector(3, { endpoint: 'https://fake-public.test' });
    const original = await stored();

    const first = await run(['--backfill-connectors']);
    expect([first.code, first.summary]).toEqual([0,
      { mode: 'backfill-connectors', scanned: 3, changed: 2, failed: 0, failures: [] }]);
    const sealed = await stored();
    for (const n of [1, 2]) {
      const row = sealed[n - 1]!;
      expect(row['connection']).toEqual({ endpoint: connection(n).endpoint });
      expect(row['connection_secrets']).not.toContain('test-reencsentinel');
      expect(Number(row['connection_secrets_bytes'])).toBeGreaterThan(0);
      expect(Number(row['connection_secrets_nodes'])).toBe(2);
      expect(opened(row)).toEqual(connection(n));
    }
    expect(sealed[2]).toEqual(original[2]);
    expect(first.stdout + first.stderr).not.toContain('test-reencsentinel');

    const second = await run(['--backfill-connectors']);
    expect([second.code, second.summary]).toEqual([0,
      { mode: 'backfill-connectors', scanned: 3, changed: 0, failed: 0, failures: [] }]);
    expect(await stored()).toEqual(sealed);

    const back = await run(['--rollback-connectors']);
    expect([back.code, back.summary]).toEqual([0,
      { mode: 'rollback-connectors', scanned: 3, changed: 2, failed: 0, failures: [] }]);
    expect(values(await stored())).toEqual(values(original));
  });

  it.each(['--backfill-connectors', '--rollback-connectors'])('%s succeeds with zero configurations', async mode => {
    const { code, summary } = await run([mode]);
    expect([code, summary]).toEqual([0, { mode: mode.slice(2), scanned: 0, changed: 0, failed: 0, failures: [] }]);
  });

  it('keeps already encrypted fields when an older writer left a newer secret readable', async () => {
    await insertConnector(1, { endpoint: 'https://fake-host.test', api_token: 'test-reencsentinel-newer' },
      sealConnection({ api_token: 'test-reencsentinel-older', undeclared: 'test-reencsentinel-kept' }, SCHEMA, service));
    expect((await run(['--backfill-connectors'])).code).toBe(0);
    const [row] = await stored();
    expect(row!['connection']).toEqual({ endpoint: 'https://fake-host.test' });
    expect(opened(row!)).toEqual({ endpoint: 'https://fake-host.test',
      api_token: 'test-reencsentinel-newer', undeclared: 'test-reencsentinel-kept' });
  });

  it('reports each row it cannot convert, leaves it unchanged and converts the others', async () => {
    const foreignKey = sealConnection({ undeclared: 'test-reencsentinel-foreign' }, SCHEMA, new EncryptionService(OTHER_KEY));
    await insertConnector(1, ['test-reencsentinel-array']);
    await insertConnector(2, connection(2), foreignKey);
    await insertConnector(3, connection(3));
    await insertConnector(4, connection(4));
    const before = await stored();
    hooks.before = async (sql, params) => {
      if (sql.startsWith('UPDATE connector_configurations') && params[0] === uuid(3)) throw new Error('test write failure');
    };

    const { code, summary, stdout } = await run(['--backfill-connectors']);
    expect([code, summary]).toEqual([1, { mode: 'backfill-connectors', scanned: 4, changed: 1, failed: 3, failures: [
      { id: uuid(1), reason: 'not_an_object' },
      { id: uuid(2), reason: 'decrypt_failed' },
      { id: uuid(3), reason: 'write_failed' },
    ] }]);
    expect(stdout).not.toContain('test-reencsentinel');
    const after = await stored();
    expect(after.slice(0, 3)).toEqual(before.slice(0, 3));
    expect(after[3]!['connection']).toEqual({ endpoint: connection(4).endpoint });
  });

  it('leaves a row it cannot decrypt untouched on rollback', async () => {
    await insertConnector(1, { endpoint: 'https://fake-host.test' },
      sealConnection({ undeclared: 'test-reencsentinel-foreign' }, SCHEMA, new EncryptionService(OTHER_KEY)));
    const before = await stored();
    const { code, summary } = await run(['--rollback-connectors']);
    expect([code, summary]).toEqual([1, { mode: 'rollback-connectors', scanned: 1, changed: 0, failed: 1,
      failures: [{ id: uuid(1), reason: 'decrypt_failed' }] }]);
    expect(await stored()).toEqual(before);
  });
});
