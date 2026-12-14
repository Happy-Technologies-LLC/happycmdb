// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-1575 item 4: provisions the staging API login's password as a pre-hashed SCRAM-SHA-256 verifier, so the plaintext
// never reaches the server as SQL text (deploy/build01-staging-app-login.sql no longer reads it). The verifier is
// RFC 5802 / PostgreSQL: SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';

const ITERATIONS = 4096;
const SALT_BYTES = 16;
const KEY_BYTES = 32;
const MIN_PASSWORD_LENGTH = 32;
const APP_LOGIN_ROLE = 'cmdb_app';
const VERIFIER_FORMAT =
  /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/;
const ASCII_ONLY = /^[^\u0080-\uffff]*$/;

/** A refusal of the provisioning rules. The message names the rule only, never a value. */
export class AppLoginPasswordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AppLoginPasswordError';
  }
}

const hmac = (key: Buffer, message: string): Buffer => createHmac('sha256', key).update(message).digest();

/**
 * The PostgreSQL SCRAM-SHA-256 verifier of `password`. SASLprep is not implemented, so a password with a non-ASCII
 * character (where SASLprep's NFKC normalisation could change the bytes) is refused: the verifier must equal what the
 * server would compute. ASCII is safe as is: SASLprep leaves printable ASCII unchanged, and for an ASCII control
 * character (a trailing newline from a secret store, say) it fails, and PostgreSQL then hashes the raw bytes (scram_build_secret),
 * as the SCRAM client of the API does at login. The password the API presents is the same string, so refusing the
 * control character would only block a deploy whose login already works.
 */
export function scramSha256Verifier(password: string, salt: Buffer = randomBytes(SALT_BYTES)): string {
  if (!ASCII_ONLY.test(password)) {
    throw new AppLoginPasswordError('the password must use ASCII characters only');
  }
  const saltedPassword = pbkdf2Sync(password, salt, ITERATIONS, KEY_BYTES, 'sha256');
  const storedKey = createHash('sha256').update(hmac(saltedPassword, 'Client Key')).digest();
  const serverKey = hmac(saltedPassword, 'Server Key');
  return `SCRAM-SHA-256$${ITERATIONS}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

/** The part of PostgresClient this module needs: `transaction`, whose callback runs plain-text queries. */
export interface AppLoginDb {
  transaction<T>(callback: (client: { query(text: string): Promise<unknown> }) => Promise<T>): Promise<T>;
}

/** `process.env`-like: reads APP_LOGIN, APP_LOGIN_PASSWORD, POSTGRES_USER and POSTGRES_PASSWORD. */
export type AppLoginEnv = Readonly<Record<string, string | undefined>>;

export type AppLoginPasswordResult = { status: 'set' } | { status: 'rollback-mode' };

/**
 * Sets cmdb_app's password from APP_LOGIN_PASSWORD as a pre-hashed verifier. Rollback mode (APP_LOGIN is the owner
 * login, POSTGRES_USER) does nothing. The plaintext is never in a query, a parameter or a message.
 */
export async function provisionAppLoginPassword(
  db: AppLoginDb,
  env: AppLoginEnv,
): Promise<AppLoginPasswordResult> {
  const appLogin = env['APP_LOGIN'] ?? '';
  const password = env['APP_LOGIN_PASSWORD'] ?? '';
  if (appLogin === '') {
    throw new AppLoginPasswordError('APP_LOGIN is required');
  }
  if (appLogin === env['POSTGRES_USER']) {
    return { status: 'rollback-mode' };
  }
  if (appLogin !== APP_LOGIN_ROLE) {
    throw new AppLoginPasswordError('POSTGRES_APP_USER must be cmdb_app, or the owner login to roll back');
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new AppLoginPasswordError('POSTGRES_APP_PASSWORD must be at least 32 characters');
  }
  if (password === env['POSTGRES_PASSWORD']) {
    throw new AppLoginPasswordError(
      'POSTGRES_APP_PASSWORD must differ from the owner password (restore it after a rollback)',
    );
  }
  const verifier = scramSha256Verifier(password);
  if (!VERIFIER_FORMAT.test(verifier)) {
    throw new AppLoginPasswordError('the computed verifier is malformed');
  }
  await db.transaction(async (client) => {
    // Superuser-only settings (the owner is the image's bootstrap superuser), first: the verifier is the next statement.
    await client.query(`SET LOCAL log_statement = 'none'`);
    await client.query('SET LOCAL log_min_duration_statement = -1');
    await client.query(`SET LOCAL log_min_error_statement = 'panic'`);
    // The verifier alphabet (base64, '$', ':') holds no quote, so no escaping is needed.
    await client.query(`ALTER ROLE ${APP_LOGIN_ROLE} PASSWORD '${verifier}'`);
  });
  return { status: 'set' };
}
