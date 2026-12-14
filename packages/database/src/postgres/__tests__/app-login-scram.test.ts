// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-1575 item 4: the pre-hashed SCRAM-SHA-256 verifier of the staging API login. The oracle is an independent RFC 5802
// computation; the server check runs the real ALTER ROLE on PGlite and reads pg_authid.rolpassword back (a server that did
// not recognise the string as a verifier would have hashed it again).
import { createHash, createHmac, pbkdf2Sync } from 'node:crypto';
import { fork } from 'child_process';
import { join } from 'path';
import { AppLoginDb, AppLoginEnv, provisionAppLoginPassword, scramSha256Verifier } from '../app-login-scram';

const PASSWORD = 'test-password-0123456789-abcdefghijklmnopqrstuvwxyz'.slice(0, 40);
const OWNER_PASSWORD = 'test-owner-password-9876543210-zyxwvutsrq';
const SALT = Buffer.from('0123456789abcdef');
const FORMAT = /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/;

/** RFC 5802, written out independently of the module under test. */
function oracle(password: string, salt: Buffer, rounds: number): { stored: string; server: string } {
  const salted = pbkdf2Sync(Buffer.from(password, 'utf8'), salt, rounds, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  return {
    stored: createHash('sha256').update(clientKey).digest('base64'),
    server: createHmac('sha256', salted).update('Server Key').digest('base64'),
  };
}
const keysOf = (verifier: string) => {
  const [, , keys] = verifier.split('$');
  const [stored, server] = keys.split(':');
  return { stored, server };
};

const host = fork(join(__dirname, '../../../../api-server/src/rest/routes/__tests__/fixtures/pglite-host.cjs'), [],
  { serialization: 'advanced' });
let serial = 0;
const pending = new Map<number, { resolve: (rows: unknown[]) => void; reject: (error: Error) => void }>();
host.on('message', ({ id, rows, error }: { id: number; rows: unknown[]; error?: string }) => {
  const reply = pending.get(id)!;
  pending.delete(id);
  if (error) reply.reject(new Error(error));
  else reply.resolve(rows);
});
function exec(sql: string): Promise<unknown[]> {
  const id = serial++;
  const { promise, resolve, reject } = Promise.withResolvers<unknown[]>();
  pending.set(id, { resolve, reject });
  host.send({ id, op: /^\s*SELECT/i.test(sql) ? 'query' : 'exec', sql, params: [] });
  return promise;
}
afterAll(() => host.kill());

/** A thin adapter that runs the transaction on PGlite: BEGIN, the callback, COMMIT (ROLLBACK on error). */
const pgliteDb: AppLoginDb = {
  async transaction(callback) {
    await exec('BEGIN');
    try {
      const result = await callback({ query: (text) => exec(text) });
      await exec('COMMIT');
      return result;
    } catch (error) {
      await exec('ROLLBACK');
      throw error;
    }
  },
};

/** A recording stand-in for the database dependency (the code under test is the provisioning, not the pool). */
function recordingDb() {
  const statements: string[] = [];
  let transactions = 0;
  const db: AppLoginDb = {
    async transaction(callback) {
      transactions += 1;
      return callback({ query: async (text: string) => { statements.push(text); return undefined; } });
    },
  };
  return { db, statements, transactions: () => transactions };
}

const env = (overrides: Record<string, string | undefined> = {}): AppLoginEnv => ({
  APP_LOGIN: 'cmdb_app',
  APP_LOGIN_PASSWORD: PASSWORD,
  POSTGRES_USER: 'cmdb_user',
  POSTGRES_PASSWORD: OWNER_PASSWORD,
  ...overrides,
});

describe('scramSha256Verifier', () => {
  it('has the PostgreSQL format with 4096 iterations and a random salt', () => {
    expect(PASSWORD).toHaveLength(40);
    const first = scramSha256Verifier(PASSWORD);
    expect(first).toMatch(FORMAT);
    expect(first).not.toBe(scramSha256Verifier(PASSWORD));
  });

  it('is deterministic for an explicit salt', () => {
    expect(scramSha256Verifier(PASSWORD, SALT)).toBe(scramSha256Verifier(PASSWORD, SALT));
  });

  it('equals an independent RFC 5802 computation, and not one with 4095 rounds', () => {
    const verifier = scramSha256Verifier(PASSWORD, SALT);
    const expected = oracle(PASSWORD, SALT, 4096);
    expect(verifier.startsWith(`SCRAM-SHA-256$4096:${SALT.toString('base64')}$`)).toBe(true);
    expect(keysOf(verifier)).toEqual(expected);
    expect(keysOf(verifier)).not.toEqual(oracle(PASSWORD, SALT, 4095));
  });

  it('refuses a non-ASCII character', () => {
    expect(() => scramSha256Verifier(`${PASSWORD}é`, SALT)).toThrow(/ASCII characters only/);
  });

  // The Build01 staging secret carried a trailing newline (41 bytes): PostgreSQL hashes such a password as raw bytes
  // (SASLprep fails on a control character), and the API presents the same bytes at login.
  it.each([['newline', '\n'], ['tab', '\t'], ['DEL', '\x7f']])(
    'hashes the raw bytes of a password with a trailing %s',
    (_name, tail) => {
      const password = `${PASSWORD}${tail}`;
      expect(keysOf(scramSha256Verifier(password, SALT))).toEqual(oracle(password, SALT, 4096));
      expect(keysOf(scramSha256Verifier(password, SALT))).not.toEqual(keysOf(scramSha256Verifier(PASSWORD, SALT)));
    },
  );
});

describe('provisionAppLoginPassword', () => {
  it('leaves the verifier unchanged in pg_authid on a real server', async () => {
    await exec('CREATE ROLE cmdb_app LOGIN');
    expect(await provisionAppLoginPassword(pgliteDb, env())).toEqual({ status: 'set' });
    const [row] = (await exec("SELECT rolpassword FROM pg_authid WHERE rolname = 'cmdb_app'")) as { rolpassword: string }[];
    expect(row.rolpassword).toMatch(FORMAT);
    // The stored verifier derives from the password (a SCRAM verifier proves the password, not a re-hash of the string).
    const salt = Buffer.from(row.rolpassword.split('$')[1].split(':')[1], 'base64');
    expect(keysOf(row.rolpassword)).toEqual(oracle(PASSWORD, salt, 4096));
  }, 30000);

  it('never sends the plaintext, and sets the log masks before the one ALTER ROLE', async () => {
    const { db, statements } = recordingDb();
    expect(await provisionAppLoginPassword(db, env())).toEqual({ status: 'set' });
    expect(statements.some((text) => text.includes(PASSWORD))).toBe(false);
    const alters = statements.filter((text) => text.includes('PASSWORD'));
    expect(alters).toHaveLength(1);
    expect(alters[0].startsWith("ALTER ROLE cmdb_app PASSWORD 'SCRAM-SHA-256$4096:")).toBe(true);
    const alter = statements.indexOf(alters[0]);
    for (const setting of ['log_statement', 'log_min_duration_statement', 'log_min_error_statement']) {
      const at = statements.findIndex((text) => text.startsWith(`SET LOCAL ${setting}`));
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThan(alter);
    }
  });

  const refusals: [string, Record<string, string | undefined>, RegExp][] = [
    ['a login other than cmdb_app', { APP_LOGIN: 'someone_else' }, /POSTGRES_APP_USER/],
    ['a 31-character password', { APP_LOGIN_PASSWORD: PASSWORD.slice(0, 31) }, /at least 32/],
    ['the owner password', { APP_LOGIN_PASSWORD: OWNER_PASSWORD, POSTGRES_PASSWORD: OWNER_PASSWORD }, /differ from the owner/],
    ['a non-ASCII password', { APP_LOGIN_PASSWORD: `${PASSWORD}é` }, /ASCII characters only/],
  ];
  it.each(refusals)('refuses %s without a query or the password in the message', async (_name, overrides, rule) => {
    const { db, statements, transactions } = recordingDb();
    const password = overrides['APP_LOGIN_PASSWORD'] ?? PASSWORD;
    const error = await provisionAppLoginPassword(db, env(overrides)).then(() => undefined, (e: Error) => e);
    expect(error?.message).toMatch(rule);
    expect(error?.message).not.toContain(password);
    expect(statements).toEqual([]);
    expect(transactions()).toBe(0);
  });

  it('sets the verifier of a password with a trailing newline, as the Build01 staging secret has', async () => {
    const { db, statements } = recordingDb();
    const password = `${PASSWORD}\n`;
    expect(await provisionAppLoginPassword(db, env({ APP_LOGIN_PASSWORD: password }))).toEqual({ status: 'set' });
    expect(statements.filter((text) => text.startsWith("ALTER ROLE cmdb_app PASSWORD 'SCRAM-SHA-256$4096:"))).toHaveLength(1);
    expect(statements.some((text) => text.includes(password))).toBe(false);
  });

  it('accepts exactly 32 characters', async () => {
    const { db, statements } = recordingDb();
    expect(await provisionAppLoginPassword(db, env({ APP_LOGIN_PASSWORD: PASSWORD.slice(0, 32) }))).toEqual({ status: 'set' });
    expect(statements.filter((text) => text.startsWith('ALTER ROLE'))).toHaveLength(1);
  });

  it('does nothing in rollback mode, even when the app password equals the owner password', async () => {
    const { db, statements, transactions } = recordingDb();
    const result = await provisionAppLoginPassword(db, env({
      APP_LOGIN: 'cmdb_user', APP_LOGIN_PASSWORD: OWNER_PASSWORD,
    }));
    expect(result).toEqual({ status: 'rollback-mode' });
    expect(statements).toEqual([]);
    expect(transactions()).toBe(0);
  });
});
