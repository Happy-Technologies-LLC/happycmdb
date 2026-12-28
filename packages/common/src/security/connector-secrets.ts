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

import { isDeepStrictEqual } from 'util';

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

const own = (object: JsonObject, name: string): unknown =>
  Object.prototype.hasOwnProperty.call(object, name) ? object[name] : undefined;

/** The field declarations of `{properties: {...}}` or of a flat `{name: {type, ...}}` map. */
function schemaFields(schema: unknown): JsonObject {
  const root = isConnectionObject(schema) ? schema : {};
  const properties = root['properties'];
  return isConnectionObject(properties) ? properties : root;
}

/** How the schema declares `name`; undefined when it does not. */
function declaredAs(fields: JsonObject, name: string): 'secret' | 'readable' | undefined {
  const field = own(fields, name);
  if (!isConnectionObject(field)) {
    return undefined;
  }
  return field['sensitive'] === true || field['type'] === 'password' || field['format'] === 'password'
    ? 'secret'
    : 'readable';
}

/** Whether `name` may be stored readable: declared by the schema, not marked secret, and not a nested object. */
function staysReadable(fields: JsonObject, name: string, value: unknown): boolean {
  return declaredAs(fields, name) === 'readable' && (Array.isArray(value) ? value.every(isScalar) : isScalar(value));
}

/** Divides a connection by the connector's schema: `{properties: {...}}` or a flat `{name: {type, ...}}` map. */
export function splitConnection(connection: JsonObject, schema: unknown): { readable: JsonObject; secret: JsonObject } {
  const fields = schemaFields(schema);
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

export const CONNECTOR_SECRETS_REQUIRED =
  'Changing where this connector connects requires its saved secrets to be supplied again';

export class ConnectorSecretsRequiredError extends Error {
  constructor() {
    super(CONNECTOR_SECRETS_REQUIRED);
    this.name = 'ConnectorSecretsRequiredError';
  }
}

/**
 * Connection fields that cannot move a secret or weaken who receives it. Every other field not marked secret can,
 * a new one included, until it is listed here. `sync_direction`: no connector reads it.
 */
const HARMLESS_FIELDS: ReadonlySet<string> = new Set(['sync_direction']);

/** A value as connectors read it: absent, null and empty are the same; only `false` turns `verify_ssl` off. */
function asRead(name: string, value: unknown): unknown {
  if (name === 'verify_ssl') {
    return value !== false;
  }
  return value === null || value === '' ? undefined : value;
}

/** Whether any of the saved `value` is still there after mergeConnectionPatch applies `patch` to it. */
function survives(value: unknown, patch: unknown): boolean {
  if (value === undefined || value === null || value === '') {
    return false; // nothing is saved
  }
  if (isConnectionObject(value)) {
    if (patch !== undefined && !isConnectionObject(patch)) {
      return false;
    }
    return Object.entries(value).some(([name, child]) => survives(child, isConnectionObject(patch) ? own(patch, name) : undefined));
  }
  // An empty object patch changes nothing.
  return patch === undefined || (isConnectionObject(patch) && Object.keys(patch).length === 0);
}

/**
 * Whether the update changes where a secret goes, or weakens who can receive it, while a saved secret is kept.
 * A field the schema does not declare counts as both: a target, and a secret.
 */
function redirectsKeptSecret(saved: JsonObject, patch: JsonObject, merged: JsonObject, schema: unknown): boolean {
  const fields = schemaFields(schema);
  const moved = Object.keys(merged).some(
    (name) =>
      declaredAs(fields, name) !== 'secret' &&
      !HARMLESS_FIELDS.has(name) &&
      !isDeepStrictEqual(asRead(name, own(saved, name)), asRead(name, merged[name])),
  );
  return moved && Object.entries(saved).some(
    ([name, value]) => declaredAs(fields, name) !== 'readable' && survives(value, own(patch, name)),
  );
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
 *
 * @throws ConnectorSecretsRequiredError when the patch redirects a saved secret it does not supply again.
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
  const opened = openConnection(row['connection'], row['connection_secrets']);
  const merged = mergeConnectionPatch(opened, patch) as JsonObject;
  if (redirectsKeptSecret(isConnectionObject(opened) ? opened : {}, patch, merged, row['configuration_schema'])) {
    throw new ConnectorSecretsRequiredError();
  }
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
