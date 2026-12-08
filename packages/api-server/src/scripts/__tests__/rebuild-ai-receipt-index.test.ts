// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1448: the receipt index rebuild CLI's environment and process contract. Its database behavior (the dry run, the
 * sha256 gate, the delete-and-resync transaction and its rollback) runs against PGlite in
 * rest/routes/__tests__/ai-c6-receipt-sync.test.ts. Here `pg` is mocked as in operator-postgres-tls-env.test.ts: a Pool that
 * is constructed is recorded and refuses every query, so "no Pool" and "no statement" are observable.
 */
import { join } from 'path';
import { MALFORMED_AMBIENT_TLS_ENV, listenStrayRedis, runOperatorCli } from './fixtures/run-operator-cli';
import { main } from '../rebuild-ai-receipt-index';

jest.mock('pg', () => {
  const actual = jest.requireActual('pg');
  const pools: unknown[] = [];
  class RecordingPool extends actual.Pool {
    constructor(options: unknown) {
      super(options);
      pools.push(this);
    }
    query(): Promise<never> {
      return Promise.reject(new Error('network disabled in test'));
    }
    connect(): Promise<never> {
      return Promise.reject(new Error('network disabled in test'));
    }
    end(): Promise<void> {
      return Promise.resolve();
    }
  }
  return { __esModule: true, default: { ...actual, Pool: RecordingPool }, Pool: RecordingPool, __pools: pools };
});
const pools = (jest.requireMock('pg') as { __pools: unknown[] }).__pools;

const ORG = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const KEY = 'test-encryption-key-0123456789abcdef';
const SHA = 'a'.repeat(64);
const ENV: Record<string, string> = {
  CMDB_RECEIPT_REBUILD_POSTGRES_HOST: '127.0.0.1', CMDB_RECEIPT_REBUILD_POSTGRES_PORT: '5432', CMDB_RECEIPT_REBUILD_POSTGRES_DB: 'cmdb',
  CMDB_RECEIPT_REBUILD_POSTGRES_USER: 'cmdb_owner', CMDB_RECEIPT_REBUILD_POSTGRES_PASSWORD: 'test-password-1',
};
const APPLY = ['--organization', ORG, '--apply', '--operator', 'ops-1', '--sha256', SHA];
const run = async (argv: string[], env: NodeJS.ProcessEnv) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, env, { stdout: line => out.push(line), stderr: line => err.push(line) });
  return { code, out, err: err.join('\n') };
};
beforeEach(() => { pools.length = 0; });

describe('connection settings (CMDB_RECEIPT_REBUILD_POSTGRES_*)', () => {
  it.each(['HOST', 'PORT', 'DB', 'USER', 'PASSWORD'])('a missing _%s exits 1 naming the variable, with no Pool constructed', async name => {
    const { [`CMDB_RECEIPT_REBUILD_POSTGRES_${name}`]: _dropped, ...env } = ENV;
    const { code, out, err } = await run(['--organization', ORG], env);
    expect([code, out, pools.length]).toEqual([1, [], 0]);
    expect(err).toContain(`CMDB_RECEIPT_REBUILD_POSTGRES_${name} is required`);
  });

  it.each(['0', '65536', 'abc', '5432.5'])('port %s exits 1 naming the variable, with no Pool constructed', async port => {
    const { code, err } = await run(['--organization', ORG], { ...ENV, CMDB_RECEIPT_REBUILD_POSTGRES_PORT: port });
    expect([code, pools.length]).toEqual([1, 0]);
    expect(err).toContain('CMDB_RECEIPT_REBUILD_POSTGRES_PORT must be a TCP port');
  });

  it('an unset _SSL on a non-loopback host exits 1 naming the variable, whatever the API server\'s own toggles say', async () => {
    const { code, err } = await run(['--organization', ORG], { ...ENV, CMDB_RECEIPT_REBUILD_POSTGRES_HOST: 'db.example.test',
      POSTGRES_SSL_MODE: 'disable', POSTGRES_SSL_ENABLED: 'off' });
    expect([code, pools.length]).toEqual([1, 0]);
    expect(err).toContain('CMDB_RECEIPT_REBUILD_POSTGRES_SSL must be set for a non-loopback host');
  });

  it('there is no connection-URL variable: DATABASE_URL and POSTGRES_* name nothing here', async () => {
    const { code, err } = await run(['--organization', ORG], { DATABASE_URL: 'postgres://u:p@127.0.0.1/db', POSTGRES_HOST: '127.0.0.1' });
    expect([code, pools.length]).toEqual([1, 0]);
    expect(err).toContain('CMDB_RECEIPT_REBUILD_POSTGRES_PORT is required');
  });
});

describe('--apply preconditions refuse before any Pool exists', () => {
  it.each([
    ['no CREDENTIAL_ENCRYPTION_KEY', {}],
    ['a 10-character CREDENTIAL_ENCRYPTION_KEY', { CREDENTIAL_ENCRYPTION_KEY: '0123456789' }],
  ])('%s', async (_label, extra) => {
    const { code, err } = await run(APPLY, { ...ENV, HIVE_C6_URL: 'http://127.0.0.1:9', ...extra });
    expect([code, pools.length]).toEqual([1, 0]);
    expect(err).toContain('CREDENTIAL_ENCRYPTION_KEY');
  });

  it.each([undefined, '', 'ftp://hive.example', 'not a url', 'https://user:pass@hive.example'])('HIVE_C6_URL %p', async url => {
    const { code, err } = await run(APPLY, { ...ENV, CREDENTIAL_ENCRYPTION_KEY: KEY, ...(url === undefined ? {} : { HIVE_C6_URL: url }) });
    expect([code, pools.length]).toEqual([1, 0]);
    expect(err).toContain('HIVE_C6_URL');
    expect(err).not.toContain('pass');
  });

  it.each([
    ['no organization', []],
    ['a malformed organization', ['--organization', 'not-a-uuid']],
    ['--apply without --operator', ['--organization', ORG, '--apply', '--sha256', SHA]],
    ['--apply without --sha256', ['--organization', ORG, '--apply', '--operator', 'ops-1']],
    ['--apply with a malformed --sha256', ['--organization', ORG, '--apply', '--operator', 'ops-1', '--sha256', 'abc']],
    ['an unknown flag', ['--organization', ORG, '--force']],
    ['a repeated flag', ['--organization', ORG, '--organization', ORG]],
  ])('%s is a usage error', async (_label, argv) => {
    const { code, out, err } = await run(argv, { ...ENV, CREDENTIAL_ENCRYPTION_KEY: KEY, HIVE_C6_URL: 'http://127.0.0.1:9' });
    expect([code, out, pools.length]).toEqual([1, [], 0]);
    expect(err).toContain('usage: rebuild-ai-receipt-index');
  });
});

describe('the CLI process', () => {
  const SCRIPT = join(__dirname, '../rebuild-ai-receipt-index.ts');
  const SECRETS = { CREDENTIAL_ENCRYPTION_KEY: KEY, HIVE_C6_URL: 'http://hive.invalid:4443/secret-path', CMDB_RECEIPT_REBUILD_POSTGRES_PASSWORD: 'test-password-1' };

  it('ignores malformed ambient API-server TLS toggles, never loads the @cmdb/database barrel, and prints no secret', async () => {
    const redis = await listenStrayRedis();
    try {
      // Postgres is not listening on port 1: the run fails at the first query, which is all this needs to reach.
      const { code, stdout, stderr } = await runOperatorCli(SCRIPT, APPLY, {
        ...ENV, ...SECRETS, CMDB_RECEIPT_REBUILD_POSTGRES_PORT: '1', ...MALFORMED_AMBIENT_TLS_ENV, ...redis.env });
      expect(stderr).not.toContain('Unsupported PostgreSQL TLS mode');
      expect(stderr).not.toContain('must be true or false');
      expect(stderr).toContain('rebuild-ai-receipt-index: failed');
      expect([code, stdout]).toEqual([1, '']);
      for (const secret of [KEY, 'hive.invalid', 'secret-path', 'test-password-1']) {
        expect(stdout).not.toContain(secret);
        expect(stderr).not.toContain(secret);
      }
      expect(redis.connections()).toBe(0);
    } finally {
      await redis.close();
    }
  }, 15000);

  it('refuses --apply without the key in the real process too, with nothing on stdout', async () => {
    const { code, stdout, stderr } = await runOperatorCli(SCRIPT, APPLY, { ...ENV, HIVE_C6_URL: 'http://127.0.0.1:9', ...MALFORMED_AMBIENT_TLS_ENV });
    expect([code, stdout]).toEqual([1, '']);
    expect(stderr).toContain('--apply needs CREDENTIAL_ENCRYPTION_KEY');
  }, 15000);
});
