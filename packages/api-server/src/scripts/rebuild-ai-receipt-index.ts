// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1448 (AAI S5): rebuilds ONE organization's ai_receipt_index from HIVE's C6 receipts projection, operator-run as the
 * migration owner (the app logins hold SELECT and INSERT only and cannot DELETE).
 *
 *   rebuild-ai-receipt-index --organization <uuid>
 *       Dry run (default): one READ ONLY transaction, no HIVE call. Prints { mode, organizationId, rows, sha256 }, the
 *       sha256 being that of the organization's receipt ids sorted ascending and joined by newlines.
 *   rebuild-ai-receipt-index --organization <uuid> --apply --operator <name> --sha256 <dry-run sha256>
 *       Re-reads the rows and refuses (exit 2, nothing written) when their sha256 is not the reviewed one. Otherwise, in ONE
 *       transaction: snapshots the rows, deletes the organization's rows and its c6_receipts cursor, resyncs from C6 on the
 *       same connection and compares. A run that reaches a page bound ends with a soft progress code (`c6_page_limit`,
 *       `c6_overlap_capped`) and a saved page cursor; the rebuild then runs again, resuming from that cursor, so a large
 *       organization takes several runs inside the one transaction (its row locks are held for the whole rebuild; the
 *       worker's statements give up on them after 5 s). A run that fails, or a progress run that stores no receipt (a C6
 *       that never ends its listing), rolls the whole transaction back (the old rows and cursor stay; exit 1, the fixed
 *       code printed). The comparison covers every column except projection_as_of; a difference is reported (C6 may have
 *       grown since), not an error.
 *
 * Connection: only CMDB_RECEIPT_REBUILD_POSTGRES_{HOST,PORT,DB,USER,PASSWORD,SSL,SSL_CA_FILE} (the user is the migration
 * owner login), with the operator TLS rules (operator-tls.ts); the API server's ambient TLS toggles are dropped.
 * --apply also needs CREDENTIAL_ENCRYPTION_KEY (the key the credential was stored with) and HIVE_C6_URL.
 * Prints counts, hashes and fixed codes only: never the token, the key, a URL, a connection setting, a receipt or an error
 * message.
 *
 * Imports are direct relative paths, never `@cmdb/database` or `@cmdb/discovery-engine`: the barrel opens Redis at load.
 * Scripts are excluded from compilation, so relative `src` imports are safe here (and only here).
 */
import { createHash } from 'crypto';
import type { PoolClient } from 'pg';
import { getEncryptionService } from '../../../common/src/services/encryption.service';
import { AIReceiptIndex, type AIReceiptRow } from '../../../database/src/ai-inventory/ai-receipt-index';
import { AISyncCursors } from '../../../database/src/ai-inventory/ai-sync-cursors';
import { PostgresClient } from '../../../database/src/postgres/client';
import { CredentialCRUDService } from '../../../database/src/postgres/credential-services/crud.service';
import { c6Origin } from '../../../discovery-engine/src/ai-sync/c6-client';
import { runC6ReceiptSync } from '../../../discovery-engine/src/ai-sync/c6-receipt-run';
import { isolateOperatorEnvironment, resolveOperatorPostgresTls } from './operator-tls';

const PREFIX = 'CMDB_RECEIPT_REBUILD';
const STREAM = 'c6_receipts';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USAGE = 'usage: rebuild-ai-receipt-index --organization <uuid> [--apply --operator <name> --sha256 <dry-run sha256>]';

/** An expected refusal: fixed text and the exit code it maps to. */
class Refusal extends Error {
  constructor(message: string, readonly exitCode: 1 | 2 = 1) {
    super(message);
  }
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.length === 0) throw new Refusal(`${name} is required`);
  return value;
}

interface Args { organizationId: string; apply: boolean; operator: string; sha256: string }

function parseArgs(argv: readonly string[]): Args {
  const values = new Map<string, string>();
  let apply = false;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === '--apply') {
      apply = true;
    } else if (['--organization', '--operator', '--sha256'].includes(flag) && argv[i + 1] !== undefined && !values.has(flag)
      && !argv[i + 1]!.startsWith('--')) {
      values.set(flag, argv[++i]!);
    } else {
      throw new Refusal(USAGE); // an unknown, repeated or valueless flag never drops the gate
    }
  }
  const [organizationId, operator, sha256] = [values.get('--organization') ?? '', values.get('--operator') ?? '', values.get('--sha256') ?? ''];
  if (!UUID.test(organizationId) || (apply && (operator.trim() === '' || !/^[0-9a-f]{64}$/.test(sha256))) || (!apply && (operator !== '' || sha256 !== ''))) {
    throw new Refusal(USAGE);
  }
  return { organizationId, apply, operator, sha256 };
}

function connect(env: NodeJS.ProcessEnv): PostgresClient {
  const port = Number(required(env, `${PREFIX}_POSTGRES_PORT`));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Refusal(`${PREFIX}_POSTGRES_PORT must be a TCP port`);
  const host = required(env, `${PREFIX}_POSTGRES_HOST`);
  const { ssl, sslCa } = resolveOperatorPostgresTls(env, PREFIX, host);
  return new PostgresClient({
    _host: host,
    _port: port,
    _database: required(env, `${PREFIX}_POSTGRES_DB`),
    _user: required(env, `${PREFIX}_POSTGRES_USER`),
    _password: required(env, `${PREFIX}_POSTGRES_PASSWORD`),
    ssl,
    ...(sslCa === undefined ? {} : { sslCa }),
  });
}

/** Hex sha256 of the receipt ids, sorted ascending, joined by newlines. */
const idsHash = (rows: readonly AIReceiptRow[]): string =>
  createHash('sha256').update([...rows.map(r => r.receiptId)].sort().join('\n')).digest('hex');

const summary = (rows: readonly AIReceiptRow[]) => ({ rows: rows.length, sha256: idsHash(rows) });

/** Every stored column except projection_as_of (organization_id is the scope of both sides). */
const same = (a: AIReceiptRow, b: AIReceiptRow): boolean => a.requestId === b.requestId && a.serviceId === b.serviceId
  && a.releaseDigest === b.releaseDigest && a.runId === b.runId && a.outcomeStatus === b.outcomeStatus && a.signedBy === b.signedBy
  && a.signedAt.getTime() === b.signedAt.getTime();

function compare(before: readonly AIReceiptRow[], after: readonly AIReceiptRow[]) {
  const held = new Map(before.map(r => [r.receiptId, r]));
  const now = new Map(after.map(r => [r.receiptId, r]));
  const missing = before.filter(r => !now.has(r.receiptId)).length;
  const added = after.filter(r => !held.has(r.receiptId)).length;
  const changed = after.filter(r => held.has(r.receiptId) && !same(held.get(r.receiptId)!, r)).length;
  return { identicalExceptProjectionAsOf: missing + added + changed === 0, missing, added, changed };
}

type Applied = { kind: 'mismatch' } | { kind: 'done'; before: AIReceiptRow[]; after: AIReceiptRow[] };

/** The resync's failure: thrown inside the transaction so it rolls back; carries the fixed code only. */
class ResyncFailed extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/**
 * CLI entry: validates arguments and the environment before any client exists, then runs the dry run or the rebuild,
 * prints the JSON summary and returns the exit code.
 */
export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  io: { stdout: (line: string) => void; stderr: (line: string) => void }
): Promise<number> {
  let postgres: PostgresClient | undefined;
  // Fixed text only: never a token, a key, a URL, a row or an error message.
  const fail = (message: string, code: 1 | 2): number => (io.stderr(`rebuild-ai-receipt-index: ${message}`), code);
  try {
    const args = parseArgs(argv);
    let baseUrl = '';
    if (args.apply) {
      const key = env['CREDENTIAL_ENCRYPTION_KEY'] ?? '';
      if (key.length < 32) throw new Refusal('refused: --apply needs CREDENTIAL_ENCRYPTION_KEY (at least 32 characters)');
      const origin = c6Origin(env['HIVE_C6_URL']);
      if (origin === null) throw new Refusal('refused: --apply needs HIVE_C6_URL, an http(s) URL');
      baseUrl = origin;
      getEncryptionService(key);
    }
    try {
      postgres = connect(env);
    } catch (error) {
      // Only the variable-naming refusals of the connection settings and the TLS rules (fixed text, never a value).
      throw error instanceof Refusal ? error : new Refusal(error instanceof Error ? error.message : 'invalid connection settings');
    }
    const { organizationId } = args;

    if (!args.apply) {
      const client = await postgres.getClient();
      try {
        await client.query('BEGIN READ ONLY');
        const rows = await new AIReceiptIndex(client).list(organizationId);
        await client.query('COMMIT');
        io.stdout(JSON.stringify({ mode: 'dry-run', organizationId, ...summary(rows) }));
        return 0;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }

    // The principal first: a missing or invalid credential refuses before anything is deleted.
    const principal = await new CredentialCRUDService(postgres.pool).resolveHiveC6Principal(organizationId);
    if ('code' in principal) return fail(`refused: ${principal.code}`, 1);

    const applied = await postgres.transaction<Applied>(async (client: PoolClient) => {
      await client.query("SET LOCAL lock_timeout = '5s'");
      const receipts = new AIReceiptIndex(client);
      const cursors = new AISyncCursors(client);
      const before = await receipts.list(organizationId);
      if (idsHash(before) !== args.sha256) return { kind: 'mismatch' };
      await receipts.deleteAll(organizationId);
      await cursors.reset(organizationId, STREAM);
      // Both stores on THIS client: another connection would not see the uncommitted delete and would wait on its locks.
      for (;;) {
        const result = await runC6ReceiptSync({ receipts, cursors }, organizationId, principal.token, baseUrl);
        if (!result.success) throw new ResyncFailed(result.code ?? 'c6_unavailable'); // rolls the transaction back
        if (result.code === undefined) break; // the walk reached the end of the listing
        // A progress run: the next one resumes from the saved cursor. The index started empty, so a genuine run stores some.
        if (result.inserted === 0) throw new ResyncFailed(result.code);
      }
      return { kind: 'done', before, after: await receipts.list(organizationId) };
    });
    if (applied.kind === 'mismatch') return fail('refused: the live rows differ from the reviewed dry run (--sha256)', 2);
    io.stdout(JSON.stringify({ mode: 'apply', operator: args.operator, organizationId, before: summary(applied.before),
      after: summary(applied.after), ...compare(applied.before, applied.after) }));
    return 0;
  } catch (error) {
    if (error instanceof Refusal) return fail(error.message, error.exitCode);
    if (error instanceof ResyncFailed) return fail(`resync failed, nothing changed (${error.code})`, 1);
    return fail(`failed (${error instanceof Error ? error.name : 'unknown'})`, 1);
  } finally {
    await postgres?.close().catch(() => undefined);
  }
}

if (require.main === module) {
  // stdout is reserved for the JSON summary; every other stdout write (the shared winston Console transport, libraries)
  // goes to stderr.
  const writeSummary = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr);
  // PostgresClient also reads the API server's own TLS toggles from process.env; this tool's connection is defined only by
  // CMDB_RECEIPT_REBUILD_*, so drop them before any client exists.
  isolateOperatorEnvironment(process.env);
  // Explicit exit so a lingering driver socket cannot keep the process alive.
  void main(process.argv.slice(2), process.env, {
    stdout: line => writeSummary(`${line}\n`),
    stderr: line => process.stderr.write(`${line}\n`),
  }).then(code => process.exit(code));
}
