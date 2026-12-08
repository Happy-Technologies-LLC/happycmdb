// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-1448: the receipt index store is insert-if-absent and organization-scoped on every statement (PGlite, migration 059).
// The structural-typing block proves the sync run's injected store and cursor interfaces are satisfied by the real classes.
import { fork } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { C6CursorStore, C6ReceiptStore } from '../../../../discovery-engine/src/ai-sync/c6-receipt-run';
import { AIReceiptIndex, type AIReceiptRow } from '../ai-receipt-index';
import { AISyncCursors } from '../ai-sync-cursors';

const PACKAGES = join(__dirname, '../../../..');
const host = fork(join(PACKAGES, 'api-server/src/rest/routes/__tests__/fixtures/pglite-host.cjs'), [], { serialization: 'advanced' });
let serial = 0;
const pending = new Map<number, PromiseWithResolvers<{ rows: any[] }>>();
host.on('message', ({ id, rows, error }: { id: number; rows: any[]; error?: string }) => {
  const call = pending.get(id)!;
  pending.delete(id);
  if (error) call.reject(new Error(error));
  else call.resolve({ rows });
});
function sql(text: string, params: unknown[] = [], op: 'query' | 'exec' = 'query') {
  const call = Promise.withResolvers<{ rows: any[] }>();
  pending.set(serial, call);
  host.send({ id: serial++, op, sql: text, params });
  return call.promise;
}
const A = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const DIGEST = `sha256:${'c'.repeat(64)}`;
const row = (id: string, over: Partial<AIReceiptRow> = {}): AIReceiptRow => ({ receiptId: id, requestId: 'req-1', serviceId: 'svc-1',
  releaseDigest: DIGEST, runId: 'run-1', outcomeStatus: 'allowed', signedBy: 'signer-1', signedAt: new Date('2026-12-01T00:00:00Z'), ...over });

beforeAll(async () => {
  const migration = readFileSync(join(__dirname, '../../postgres/migrations/059_ai_receipt_index.sql'), 'utf8');
  await sql(`BEGIN;\n${migration}\nCOMMIT;`, [], 'exec');
}, 30000);
afterAll(() => host.kill());

// Compile-time: the real classes satisfy what the dependency-free run declares.
const typed: { receipts: C6ReceiptStore; cursors: C6CursorStore } = { receipts: new AIReceiptIndex({ query: sql }), cursors: new AISyncCursors({ query: sql }) };

it('insertIfAbsent adds only receipts the organization does not hold and never edits a held one', async () => {
  const index = new AIReceiptIndex({ query: sql });
  const first = new Date('2026-12-02T00:00:00Z');
  expect(await index.insertIfAbsent(A, [row('r1'), row('r2', { signedAt: new Date('2026-12-03T00:00:00Z') })], first)).toBe(2);
  // Again, with a later projection and a changed body for r1, plus one new receipt: only r3 is new, r1 and r2 are untouched.
  expect(await index.insertIfAbsent(A, [row('r1', { runId: 'changed' }), row('r2'), row('r3')], new Date('2026-12-09T00:00:00Z'))).toBe(1);
  expect(await index.insertIfAbsent(A, [], first)).toBe(0);
  expect((await sql('SELECT receipt_id, run_id, projection_as_of FROM ai_receipt_index WHERE organization_id = $1 ORDER BY receipt_id', [A])).rows)
    .toEqual([{ receipt_id: 'r1', run_id: 'run-1', projection_as_of: first }, { receipt_id: 'r2', run_id: 'run-1', projection_as_of: first },
      { receipt_id: 'r3', run_id: 'run-1', projection_as_of: new Date('2026-12-09T00:00:00Z') }]);
  expect(await index.maxSignedAt(A)).toEqual(new Date('2026-12-03T00:00:00Z'));
});

it('reads and inserts are organization-scoped: the same receipt id of another organization is another row', async () => {
  const index = new AIReceiptIndex({ query: sql });
  expect(await index.maxSignedAt(B)).toBeNull();
  expect(await index.list(B)).toEqual([]);
  expect(await index.insertIfAbsent(B, [row('r1', { runId: 'run-of-b', signedAt: new Date('2026-12-07T00:00:00Z') })], new Date('2026-12-08T00:00:00Z'))).toBe(1);
  expect((await index.list(A)).map(r => [r.receiptId, r.runId])).toEqual([['r1', 'run-1'], ['r2', 'run-1'], ['r3', 'run-1']]);
  expect((await index.list(B)).map(r => [r.receiptId, r.runId])).toEqual([['r1', 'run-of-b']]);
  expect(await index.maxSignedAt(B)).toEqual(new Date('2026-12-07T00:00:00Z'));
  expect(await index.maxSignedAt(A)).toEqual(new Date('2026-12-03T00:00:00Z'));
  expect(typed).toBeDefined();
});
