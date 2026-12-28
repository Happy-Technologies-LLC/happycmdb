// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-4188: connector connection secrets at rest. This is the only split-and-encrypt code.
 *
 * `connector_configurations.connection` keeps the top-level fields the installed connector's schema declares and does
 * not mark secret. Every other field is stored as one encrypted JSON object in `connection_secrets`, with the size it
 * would have had as jsonb in `connection_secrets_bytes` / `connection_secrets_nodes`, so that the stored-JSON budget
 * of migration 064 still counts it. Plaintext secrets are never sent to PostgreSQL.
 */

import { EncryptionService, getEncryptionService } from '../services/encryption.service';

type JsonObject = Record<string, unknown>;

export interface SealedConnection {
  connection: JsonObject;
  secrets: string | null;
  secretsBytes: number;
  secretsNodes: number;
}

/** Runs one statement on the connection that holds the caller's transaction. */
export type ConnectorQuery = (sql: string, params: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

export const CONNECTOR_SECRETS_UNREADABLE = 'CONNECTOR_SECRETS_UNREADABLE';

export function isConnectionObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const isScalar = (value: unknown): boolean =>
  value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

/** Whether `name` may be stored readable: declared by the schema, not marked secret, and not a nested object. */
function staysReadable(fields: JsonObject, name: string, value: unknown): boolean {
  const field = Object.prototype.hasOwnProperty.call(fields, name) ? fields[name] : undefined;
  if (!isConnectionObject(field)) {
    return false;
  }
  if (field['sensitive'] === true || field['type'] === 'password' || field['format'] === 'password') {
    return false;
  }
  return Array.isArray(value) ? value.every(isScalar) : isScalar(value);
}

/** Divides a connection by the connector's schema: `{properties: {...}}` or a flat `{name: {type, ...}}` map. */
export function splitConnection(connection: JsonObject, schema: unknown): { readable: JsonObject; secret: JsonObject } {
  const root = isConnectionObject(schema) ? schema : {};
  const properties = root['properties'];
  const fields = isConnectionObject(properties) ? properties : root;
  const readable: Array<[string, unknown]> = [];
  const secret: Array<[string, unknown]> = [];
  for (const entry of Object.entries(connection)) {
    (staysReadable(fields, entry[0], entry[1]) ? readable : secret).push(entry);
  }
  // fromEntries defines own properties, so a key such as __proto__ stays a key.
  return { readable: Object.fromEntries(readable), secret: Object.fromEntries(secret) };
}

/** Length of a number as jsonb prints it: plain decimal, never an exponent. */
function numberLength(value: number): number {
  const text = JSON.stringify(value);
  const exponential = /^(-?)\d(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (exponential === null) {
    return text.length;
  }
  const [, sign = '', fraction = '', power] = exponential;
  const exponent = Number(power);
  return sign.length + (exponent > 0 ? 1 + exponent : 2 - exponent + fraction.length);
}

const stringLength = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** `octet_length(value::jsonb::text)` and `connector_jsonb_nodes(value::jsonb)` of a JSON value. */
function jsonbSize(value: unknown, depth: number): { bytes: number; nodes: number } {
  let bytes: number;
  let nodes = 1;
  if (value !== null && typeof value === 'object') {
    const array = Array.isArray(value);
    const entries = Object.entries(value);
    // Brackets, plus ", " between children; each object key adds itself and ": ".
    bytes = 2 + Math.max(entries.length - 1, 0) * 2;
    for (const [key, child] of entries) {
      const size = jsonbSize(child, depth + 1);
      bytes += size.bytes + (array ? 0 : stringLength(key) + 2);
      nodes += size.nodes;
    }
  } else {
    bytes = typeof value === 'number' ? numberLength(value) : stringLength(value);
  }
  return { bytes, nodes: depth > 12 ? 4097 : nodes };
}

/**
 * Splits and encrypts a whole connection. Without a secret value the encryption service is not constructed; with one
 * and no usable key this throws, so a secret is never stored readable.
 */
export function sealConnection(connection: JsonObject, schema: unknown, service?: EncryptionService): SealedConnection {
  const { readable, secret } = splitConnection(connection, schema);
  if (Object.keys(secret).length === 0) {
    return { connection: readable, secrets: null, secretsBytes: 0, secretsNodes: 0 };
  }
  const size = jsonbSize(secret, 0);
  return {
    connection: readable,
    secrets: (service ?? getEncryptionService()).encryptCredential(secret),
    secretsBytes: size.bytes,
    secretsNodes: size.nodes - 1,
  };
}

/**
 * The connection as it was saved. A key present in both wins from `connection`: only a writer that predates
 * `connection_secrets` can put one there, so it is the newer value.
 */
export function openConnection(connection: unknown, secrets: unknown, service?: EncryptionService): JsonObject {
  if (secrets === null || secrets === undefined) {
    return connection as JsonObject; // nothing moved: the stored value as it is
  }
  let opened: unknown;
  try {
    opened = (service ?? getEncryptionService()).decryptCredential(secrets as string);
  } catch {
    throw new Error(CONNECTOR_SECRETS_UNREADABLE);
  }
  if (!isConnectionObject(opened)) {
    throw new Error(CONNECTOR_SECRETS_UNREADABLE);
  }
  return { ...opened, ...(isConnectionObject(connection) ? connection : {}) };
}

/** `public.connector_jsonb_merge` (migration 023) in memory: objects merge, a nested {} is a no-op, the rest replace. */
export function mergeConnectionPatch(base: unknown, patch: unknown): unknown {
  if (!isConnectionObject(patch)) {
    return patch;
  }
  const merged = new Map(isConnectionObject(base) ? Object.entries(base) : []);
  for (const [key, value] of Object.entries(patch)) {
    if (isConnectionObject(value)) {
      if (Object.keys(value).length > 0) {
        merged.set(key, mergeConnectionPatch(merged.get(key), value));
      }
    } else {
      merged.set(key, value);
    }
  }
  return Object.fromEntries(merged);
}

/** Locks one configuration row and reads its stored connection and its connector's schema. */
export const selectConnectionForUpdate = (where: string): string =>
  `SELECT c.connection, c.connection_secrets, ic.configuration_schema
     FROM connector_configurations c
     LEFT JOIN installed_connectors ic ON ic.connector_type = c.connector_type
    WHERE ${where}
      FOR UPDATE OF c`;

/**
 * For an update, inside the caller's transaction: locks the owned row, applies `patch` to the opened connection and
 * seals the result. null when the organization has no such configuration. The row stays locked until the transaction
 * ends, so no concurrent patch is lost.
 */
export async function sealConnectionUpdate(
  query: ConnectorQuery,
  owned: { column: 'id' | 'name'; value: unknown; scope: [string | null, boolean] },
  patch: JsonObject,
): Promise<SealedConnection | null> {
  // The predicate of api-server's connectorPredicate.
  const { rows } = await query(
    selectConnectionForUpdate(`c.${owned.column} = $1
      AND (c.organization_id = $2 OR (c.organization_id IS NULL AND $3::boolean))`),
    [owned.value, ...owned.scope],
  );
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  const merged = mergeConnectionPatch(openConnection(row['connection'], row['connection_secrets']), patch) as JsonObject;
  return sealConnection(merged, row['configuration_schema']);
}

export const CONNECTION_COLUMNS = ['connection', 'connection_secrets', 'connection_secrets_bytes', 'connection_secrets_nodes'] as const;

/** Parameter values of CONNECTION_COLUMNS, in that order. */
export function connectionValues(sealed: SealedConnection): [string, string | null, number, number] {
  return [JSON.stringify(sealed.connection), sealed.secrets, sealed.secretsBytes, sealed.secretsNodes];
}

/** `column = $n` for CONNECTION_COLUMNS; appends their values to `values`. */
export function connectionAssignments(sealed: SealedConnection, values: unknown[]): string[] {
  return connectionValues(sealed).map((value, index) => `${CONNECTION_COLUMNS[index]} = $${values.push(value)}`);
}
