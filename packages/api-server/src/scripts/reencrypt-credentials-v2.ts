// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3448 (b): re-encrypts legacy (fixed-salt, no `v`) credential values to the v2 per-value-salt envelope, in all
 * three stores that hold one: credentials.credentials (JSONB envelope), discovery_provider_settings.encrypted_credentials
 * (base64 of the JSON envelope) and credentials.oauth_metadata->'bundle_ciphertext' (base64 of the JSON envelope).
 *
 * HAP-4188: `--backfill-connectors` and `--rollback-connectors` are separate modes; both write, one transaction per row
 * (SELECT ... FOR UPDATE). Backfill moves the secret fields of connector_configurations.connection into
 * connection_secrets (a row with no secret field left in `connection` is not rewritten; a secret found in `connection`
 * wins over the encrypted one). Rollback merges the encrypted values back into `connection` and empties the column. Both
 * print one JSON line {mode, scanned, changed, failed, failures: [{id, reason}]} and keep the exit codes below.
 *
 * Default is a DRY RUN: plain SELECTs only, it proves each legacy value decrypts and counts it `pending`. `--apply` is the
 * only accepted argument and writes: one transaction per row (SELECT ... FOR UPDATE, decrypt, re-encrypt, verify the new
 * value decrypts to the same plaintext, UPDATE that one column). v2 values are skipped without being decrypted, so a
 * re-run changes nothing. A row that cannot be read or written is left unchanged, listed by id and reason, and never
 * stops the other rows. `credentials.updated_at` advances on every rewritten `credentials` row (stores 1 and 3): the
 * existing BEFORE UPDATE trigger sets it, this script never does. discovery_provider_settings has no such trigger.
 *
 * Environment:
 *   CREDENTIAL_ENCRYPTION_KEY                   the key that encrypted the rows (at least 32 characters); env only, never argv
 *   CMDB_REENCRYPT_POSTGRES_{HOST,PORT,DB,USER,PASSWORD}
 *   CMDB_REENCRYPT_POSTGRES_SSL, CMDB_REENCRYPT_POSTGRES_SSL_CA_FILE   (see operator-tls.ts; required off loopback)
 *
 * stdout: one JSON summary (counts per store, failed rows as {store, id, reason}), never a value, ciphertext or key.
 * Exit codes: 0 completed with no failed row (a dry run with pending rows is 0), 1 a failed row or a runtime error,
 * 2 refused usage or configuration (before any connection).
 *
 * Not run automatically. Never run it against a shared environment without a full database backup.
 */

// The script builds its own EncryptionService from the env key: it never calls getEncryptionService (the process singleton)
// and never imports oauth/cipher.ts. The class comes from the @cmdb/common barrel because a relative import of
// common/src is not emitted by tsconfig.scripts.json (common is a project reference) and would not load under plain node;
// the type-only import below is erased at emit.
import {
  CONNECTOR_SECRETS_UNREADABLE, EncryptionService, connectionValues, isConnectionObject, openConnection, sealConnection,
  selectConnectionForUpdate, splitConnection, type SealedConnection,
} from '@cmdb/common';
import type { EncryptedData } from '../../../common/src/services/encryption.service';
import { PostgresClient } from '../../../database/src/postgres/client';
import { isolateOperatorEnvironment, resolveOperatorPostgresTls } from './operator-tls';

const ENV_PREFIX = 'CMDB_REENCRYPT';

/** transaction: BEGIN, work, COMMIT on one pinned connection; ROLLBACK and rethrow on any error (PostgresClient.transaction). */
export interface SqlClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  close(): Promise<void>;
  transaction<T>(work: (tx: Pick<SqlClient, 'query'>) => Promise<T>): Promise<T>;
}
type PostgresConfig = ConstructorParameters<typeof PostgresClient>[0];
export const openPostgres = (config: PostgresConfig): SqlClient => new PostgresClient(config);

export type StoreName = 'credentials' | 'discovery_provider_settings' | 'oauth_bundle';
export type FailureReason = 'undecodable' | 'decrypt_failed' | 'verify_failed' | 'write_failed';

interface StoreSpec {
  name: StoreName;
  table: string;
  column: string;
  /** Only rows that can hold an envelope are listed. */
  where: string;
  /** Stored value is the envelope object itself (store 1) or base64 of its JSON (stores 2 and 3). */
  wire: 'object' | 'base64';
}
// Constants only: no SQL fragment ever comes from the environment, argv or a row.
export const STORES: readonly StoreSpec[] = [
  { name: 'credentials', table: 'credentials', column: 'credentials', where: '', wire: 'object' },
  { name: 'discovery_provider_settings', table: 'discovery_provider_settings', column: 'encrypted_credentials', where: 'WHERE encrypted_credentials IS NOT NULL', wire: 'base64' },
  { name: 'oauth_bundle', table: 'credentials', column: 'oauth_metadata', where: 'WHERE oauth_metadata IS NOT NULL', wire: 'base64' },
];

export type Classification =
  | { kind: 'legacy'; envelope: EncryptedData }
  | { kind: 'already_v2' }
  | { kind: 'empty' }
  | { kind: 'failed'; reason: 'undecodable' };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** The envelope object a stored value wraps, or null when it is not (base64 of) a JSON object. */
function unwrap(wire: StoreSpec['wire'], stored: unknown): Record<string, unknown> | null {
  if (wire === 'object') {
    return isObject(stored) ? stored : null;
  }
  if (typeof stored !== 'string' || stored === '' || !BASE64.test(stored)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(stored, 'base64').toString('utf8'));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The one value in a row that may hold an envelope: the column itself, or `bundle_ciphertext` inside `oauth_metadata`. */
function classifyWire(spec: StoreSpec, wireValue: unknown): Classification {
  const envelope = unwrap(spec.wire, wireValue);
  if (envelope === null) {
    return { kind: 'failed', reason: 'undecodable' };
  }
  const version = envelope['v'];
  if (version === 2) {
    return { kind: 'already_v2' };
  }
  if (version === undefined && typeof envelope['iv'] === 'string' && typeof envelope['encryptedData'] === 'string' && typeof envelope['authTag'] === 'string') {
    return { kind: 'legacy', envelope: envelope as unknown as EncryptedData };
  }
  return { kind: 'failed', reason: 'undecodable' };
}

/** Pure per-row classification of the value read from `spec.column`. v2 is never decrypted. */
export function classifyValue(store: StoreName, value: unknown): Classification {
  const spec = STORES.find(candidate => candidate.name === store)!;
  if (store === 'credentials') {
    return classifyWire(spec, value);
  }
  if (store === 'discovery_provider_settings') {
    return value === null || value === undefined ? { kind: 'empty' } : classifyWire(spec, value);
  }
  if (value === null || value === undefined) {
    return { kind: 'empty' };
  }
  if (!isObject(value)) {
    return { kind: 'failed', reason: 'undecodable' };
  }
  const bundle = value['bundle_ciphertext'];
  return bundle === undefined || bundle === '' ? { kind: 'empty' } : classifyWire(spec, bundle);
}

/** What to store for `envelope`: the object (store 1, sent as JSON text) or base64 of its JSON (stores 2 and 3). */
const encodeStored = (spec: StoreSpec, envelope: EncryptedData): string =>
  spec.wire === 'object' ? JSON.stringify(envelope) : Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64');

/** Opens a stored value (the column value, or store 3's bundle_ciphertext) with the shared service; throws if it cannot. */
function openWire(service: EncryptionService, spec: StoreSpec, wireValue: unknown): string {
  const envelope = unwrap(spec.wire, wireValue);
  if (envelope === null) {
    throw new Error('undecodable');
  }
  return service.decrypt(envelope as unknown as EncryptedData);
}

/** Store 3 keeps only the bundle string; the others the whole column. */
const wireOf = (spec: StoreSpec, value: unknown): unknown => (spec.name === 'oauth_bundle' ? (value as Record<string, unknown>)['bundle_ciphertext'] : value);

class RowFailure extends Error {
  constructor(readonly reason: FailureReason) {
    super(reason);
  }
}

type Outcome = 'already_v2' | 'empty' | 'pending' | 'migrated' | { failed: FailureReason };

function plain(service: EncryptionService, spec: StoreSpec, value: unknown): string {
  try {
    return openWire(service, spec, wireOf(spec, value));
  } catch {
    throw new RowFailure('decrypt_failed');
  }
}

/** Dry run: plain reads, proves a legacy value can be migrated. */
async function inspectRow(client: Pick<SqlClient, 'query'>, service: EncryptionService, spec: StoreSpec, id: string): Promise<Outcome> {
  const { rows } = await client.query(`SELECT ${spec.column} FROM ${spec.table} WHERE id = $1`, [id]);
  if (rows.length === 0) {
    return 'empty';
  }
  const classified = classifyValue(spec.name, rows[0]![spec.column]);
  if (classified.kind === 'failed') {
    return { failed: classified.reason };
  }
  if (classified.kind !== 'legacy') {
    return classified.kind;
  }
  plain(service, spec, rows[0]![spec.column]);
  return 'pending';
}

/** Apply: one transaction; the locked value is classified again, so a concurrent change is never overwritten. */
async function migrateRow(client: SqlClient, service: EncryptionService, spec: StoreSpec, id: string): Promise<Outcome> {
  return client.transaction(async tx => {
    const { rows } = await tx.query(`SELECT ${spec.column} FROM ${spec.table} WHERE id = $1 FOR UPDATE`, [id]);
    if (rows.length === 0) {
      return 'empty';
    }
    const value = rows[0]![spec.column];
    const classified = classifyValue(spec.name, value);
    if (classified.kind === 'failed') {
      return { failed: classified.reason };
    }
    if (classified.kind !== 'legacy') {
      return classified.kind;
    }
    const before = plain(service, spec, value);
    let stored: string;
    try {
      const envelope = service.encrypt(before);
      stored = encodeStored(spec, envelope);
      // The new value must open through the same path to the same plaintext before anything is written.
      if (openWire(service, spec, spec.wire === 'object' ? JSON.parse(stored) : stored) !== before) {
        throw new Error('mismatch');
      }
    } catch {
      throw new RowFailure('verify_failed');
    }
    // Store 3 replaces only the bundle_ciphertext key: provider and the inner updated_at are untouched.
    const update = spec.name === 'credentials'
      ? 'UPDATE credentials SET credentials = $2::jsonb WHERE id = $1'
      : spec.name === 'discovery_provider_settings'
        ? 'UPDATE discovery_provider_settings SET encrypted_credentials = $2 WHERE id = $1'
        : `UPDATE credentials SET oauth_metadata = jsonb_set(oauth_metadata, '{bundle_ciphertext}', to_jsonb($2::text)) WHERE id = $1`;
    await tx.query(update, [id, stored]);
    return 'migrated';
  });
}

interface StoreCounts { scanned: number; already_v2: number; empty: number; pending: number; migrated: number; failed: number }
export interface Summary {
  mode: 'dry-run' | 'apply';
  stores: Record<StoreName, StoreCounts>;
  failures: Array<{ store: StoreName; id: string; reason: FailureReason }>;
}

/** Runs every store in order 1, 2, 3; a failing row is recorded and never stops the others. */
export async function reencrypt(client: SqlClient, service: EncryptionService, apply: boolean): Promise<Summary> {
  const summary: Summary = { mode: apply ? 'apply' : 'dry-run', stores: {} as Summary['stores'], failures: [] };
  for (const spec of STORES) {
    const counts: StoreCounts = { scanned: 0, already_v2: 0, empty: 0, pending: 0, migrated: 0, failed: 0 };
    summary.stores[spec.name] = counts;
    const ids = (await client.query(`SELECT id FROM ${spec.table} ${spec.where} ORDER BY id`)).rows.map(row => String(row['id']));
    for (const id of ids) {
      let outcome: Outcome;
      try {
        outcome = apply ? await migrateRow(client, service, spec, id) : await inspectRow(client, service, spec, id);
      } catch (error) {
        if (!(error instanceof RowFailure) && !apply) {
          throw error; // a failed read in a dry run is a runtime error, not a row verdict
        }
        outcome = { failed: error instanceof RowFailure ? error.reason : 'write_failed' };
      }
      counts.scanned += 1;
      if (typeof outcome === 'string') {
        counts[outcome] += 1;
      } else {
        counts.failed += 1;
        summary.failures.push({ store: spec.name, id, reason: outcome.failed });
      }
    }
  }
  return summary;
}

export type ConnectorFailureReason = 'not_an_object' | 'decrypt_failed' | 'write_failed';
export interface ConnectorSummary {
  mode: 'backfill-connectors' | 'rollback-connectors';
  scanned: number;
  changed: number;
  failed: number;
  failures: Array<{ id: string; reason: ConnectorFailureReason }>;
}

/** What a row must become; null leaves it as it is. */
type ConnectorChange = (row: Record<string, unknown>) => SealedConnection | ConnectorFailureReason | null;

/** One transaction per configuration, in id order; a failing row is recorded, left unchanged and stops no other. */
async function eachConnector(client: SqlClient, mode: ConnectorSummary['mode'], change: ConnectorChange): Promise<ConnectorSummary> {
  const summary: ConnectorSummary = { mode, scanned: 0, changed: 0, failed: 0, failures: [] };
  const ids = (await client.query('SELECT id FROM connector_configurations ORDER BY id')).rows.map(row => String(row['id']));
  for (const id of ids) {
    let outcome: 'changed' | 'unchanged' | ConnectorFailureReason;
    try {
      outcome = await client.transaction(async tx => {
        const { rows } = await tx.query(selectConnectionForUpdate('c.id = $1'), [id]);
        const next = rows[0] ? change(rows[0]) : null;
        if (next === null) return 'unchanged';
        if (typeof next === 'string') return next;
        await tx.query(
          `UPDATE connector_configurations SET connection = $2::jsonb, connection_secrets = $3,
             connection_secrets_bytes = $4, connection_secrets_nodes = $5 WHERE id = $1`,
          [id, ...connectionValues(next)],
        );
        return 'changed';
      });
    } catch (error) {
      outcome = error instanceof Error && error.message === CONNECTOR_SECRETS_UNREADABLE ? 'decrypt_failed' : 'write_failed';
    }
    summary.scanned += 1;
    if (outcome === 'changed') {
      summary.changed += 1;
    } else if (outcome !== 'unchanged') {
      summary.failed += 1;
      summary.failures.push({ id, reason: outcome });
    }
  }
  return summary;
}

/** Moves secret fields still readable in `connection` into `connection_secrets`. */
export function backfillConnectors(client: SqlClient, service: EncryptionService): Promise<ConnectorSummary> {
  return eachConnector(client, 'backfill-connectors', row => {
    const connection = row['connection'];
    if (connection === null) return null;
    if (!isConnectionObject(connection)) return 'not_an_object';
    const schema = row['configuration_schema'];
    if (Object.keys(splitConnection(connection, schema).secret).length === 0) return null;
    const whole = openConnection(connection, row['connection_secrets'], service);
    return sealConnection(whole, schema, service);
  });
}

/** Restores rows to the pre-064 form: every value readable in `connection`, `connection_secrets` empty. */
export function rollbackConnectors(client: SqlClient, service: EncryptionService): Promise<ConnectorSummary> {
  return eachConnector(client, 'rollback-connectors', row => {
    const secrets = row['connection_secrets'];
    if (secrets === null) return null;
    return { connection: openConnection(row['connection'], secrets, service), secrets: null, secretsBytes: 0, secretsNodes: 0 };
  });
}

class UsageError extends Error {}

const required = (env: NodeJS.ProcessEnv, name: string): string => {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new UsageError(`${name} is required`);
  }
  return value;
};

function postgresConfig(env: NodeJS.ProcessEnv): PostgresConfig {
  const port = Number(required(env, `${ENV_PREFIX}_POSTGRES_PORT`));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new UsageError(`${ENV_PREFIX}_POSTGRES_PORT must be a TCP port`);
  }
  const host = required(env, `${ENV_PREFIX}_POSTGRES_HOST`);
  const { ssl, sslCa } = resolveOperatorPostgresTls(env, ENV_PREFIX, host);
  return {
    _host: host,
    _port: port,
    _database: required(env, `${ENV_PREFIX}_POSTGRES_DB`),
    _user: required(env, `${ENV_PREFIX}_POSTGRES_USER`),
    _password: required(env, `${ENV_PREFIX}_POSTGRES_PASSWORD`),
    ssl,
    ...(sslCa === undefined ? {} : { sslCa }),
  };
}

/** A close() that never settles must not hold the result hostage. */
export const CLOSE_TIMEOUT_MS = 3000;

/** CLI entry; returns the exit code. */
export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  io: { stdout: (line: string) => void; stderr: (line: string) => void },
  open: (config: PostgresConfig) => SqlClient = openPostgres,
): Promise<number> {
  // Fixed text only: never an argument, a key, a row value, a connection setting or an error message.
  const fail = (message: string, code: 1 | 2): number => (io.stderr(`reencrypt-credentials-v2: ${message}`), code);
  const [mode] = argv;
  if (argv.length > 1 || (mode !== undefined && !['--apply', '--backfill-connectors', '--rollback-connectors'].includes(mode))) {
    return fail('usage: reencrypt-credentials-v2 [--apply | --backfill-connectors | --rollback-connectors] (no argument is a dry run)', 2);
  }
  const key = env['CREDENTIAL_ENCRYPTION_KEY'] ?? '';
  if (key.length < 32) {
    return fail('refused: CREDENTIAL_ENCRYPTION_KEY must be set in the environment (at least 32 characters)', 2);
  }
  let config: PostgresConfig;
  try {
    config = postgresConfig(env);
  } catch (error) {
    // UsageError and the TLS resolver carry variable names only.
    return fail(`refused: ${error instanceof Error ? error.message : 'invalid configuration'}`, 2);
  }
  const service = new EncryptionService(key);
  let client: SqlClient | undefined;
  try {
    client = open(config);
    const summary = mode === '--backfill-connectors' ? await backfillConnectors(client, service)
      : mode === '--rollback-connectors' ? await rollbackConnectors(client, service)
        : await reencrypt(client, service, mode === '--apply');
    io.stdout(JSON.stringify(summary));
    return summary.failures.length === 0 ? 0 : 1;
  } catch (error) {
    const name = error instanceof Error && /^[A-Za-z]\w{0,63}$/.test(error.name) ? error.name : 'unknown';
    const code = (error as { code?: unknown } | null)?.code;
    return fail(`failed (${name}${typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? `, ${code}` : ''})`, 1);
  } finally {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([client?.close().catch(() => undefined), new Promise<void>(resolve => void (timer = setTimeout(resolve, CLOSE_TIMEOUT_MS)))]);
    clearTimeout(timer);
  }
}

if (require.main === module) {
  // stdout is reserved for the JSON summary; every other stdout write (the shared logger, libraries) goes to stderr.
  const writeStdout = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr);
  // PostgresClient also reads the api-server's TLS toggles; this tool is configured only by CMDB_REENCRYPT_*.
  isolateOperatorEnvironment(process.env);
  void main(process.argv.slice(2), process.env, {
    stdout: line => void writeStdout(`${line}\n`),
    stderr: line => void process.stderr.write(`${line}\n`),
  })
    .catch(() => {
      process.stderr.write('reencrypt-credentials-v2: failed (unexpected)\n');
      return 1;
    })
    // An empty write's callback fires after the summary above has flushed.
    .then(code => {
      process.exitCode = code;
      writeStdout('', () => process.exit(code));
    });
}
