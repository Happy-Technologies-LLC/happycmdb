// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-4194: the real detection engine against disposable PostgreSQL and Neo4j stores, read back through the mounted
 * anomaly and analytics routes. Only the event producer and the auth repository are faked.
 */
import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { getNeo4jClient, getPostgresClient } from '@cmdb/database';
import { loadConfig, logger } from '@cmdb/common';

const mockUsers = new Map<string, unknown>();
jest.mock('../../src/auth/neo4j-auth.repository', () => ({
  Neo4jAuthRepository: jest.fn(() => ({ findUserById: async (id: string) => mockUsers.get(id) ?? null })),
}));
const mockEmit = jest.fn();
jest.mock('@cmdb/event-processor', () => ({
  EventType: { RECONCILIATION_CONFLICT: 'reconciliation.conflict' },
  getEventProducer: () => ({ emit: (...args: unknown[]) => mockEmit(...args) }),
}));

import { getAnomalyDetectionEngine } from '@cmdb/ai-ml-engine';
import { JWTService } from '../../src/auth/jwt.service';
import { getAuthMiddleware } from '../../src/auth/auth-bootstrap';
import { anomalyRoutes } from '../../src/rest/routes/anomaly.routes';
import { analyticsRoutes } from '../../src/rest/routes/analytics.routes';

const graph = getNeo4jClient();
const sql = getPostgresClient();
const engine = getAnomalyDetectionEngine();
const jwt = new JWTService(loadConfig().auth.jwt);
const app = express();
app.use(express.json());
app.use('/api/v1', getAuthMiddleware().authenticate());
app.use('/api/v1/anomalies', anomalyRoutes);
app.use('/api/v1/analytics', analyticsRoutes);

const RUN = randomUUID().slice(0, 8);
const P = `ao-${RUN}-`;
const A = randomUUID();
const B = randomUUID();

/** A new principal per request, so per-principal anomaly read limits never decide a result. */
const auth = (organizationId: string) => {
  const user = { _id: `${P}${randomUUID()}`, _username: 'ao', _role: 'admin' as const, _enabled: true, _organizationId: organizationId };
  mockUsers.set(user._id, user);
  return { authorization: `Bearer ${jwt.generateAccessToken(user._id, user._username, user._role, organizationId, 0, Math.floor(Date.now() / 1000))}` };
};
const get = (organizationId: string, path: string) => request(app).get(`/api/v1${path}`).set(auth(organizationId));
const patch = (organizationId: string, id: string, status: string) =>
  request(app).patch(`/api/v1/anomalies/${id}/status`).set(auth(organizationId)).send({ status });
const health = (organizationId: string, ciId: string, query = '') =>
  get(organizationId, `/analytics/health-metrics/${ciId}${query}`);
const cypher = async (query: string, params: Record<string, unknown> = {}) => {
  const session = graph.getSession();
  try { return await session.run(query, params); } finally { await session.close(); }
};

const names = (org: string, calm: number) => ({
  /** Old server without relationships, ip or hostname: orphaned and missing attributes. */
  lonely: `${P}${org}-lonely`,
  hub: `${P}${org}-hub`,
  cyc1: `${P}${org}-cyc1`,
  cyc2: `${P}${org}-cyc2`,
  busy: `${P}${org}-busy`,
  calm: Array.from({ length: calm }, (_, i) => `${P}${org}-calm${i}`),
  targets: Array.from({ length: 51 }, (_, i) => `${P}${org}-target${i}`),
});
const a = names('a', 6);
const b = names('b', 19);
/** Controls of organization A that no detector may report. */
const half = `${P}a-half`;
const splitA = `${P}a-split`;
const splitB = `${P}b-split`;
const shadowed = `${P}a-shadowed`;
const controls = [half, splitA, splitB, shadowed];
/** CIs of organization A without detections, for hand-planted rows. */
const quiet = `${P}a-quiet`;
const history = `${P}a-history`;
const statuses = `${P}b-statuses`;
/** CIs whose owner cannot be proven; each would otherwise be an orphan with missing attributes. */
const unowned = [`${P}u-noorg`, `${P}u-badorg`, `${P}u-noinc`, `${P}u-badinc`];

const detected = (org: ReturnType<typeof names>) => [org.lonely, org.hub, org.cyc1, org.cyc2, org.busy];
const expected = (org: ReturnType<typeof names>) => [
  `${org.lonely} orphaned_ci`, `${org.lonely} missing_required_attribute`, `${org.hub} unusual_dependency_count`,
  `${org.cyc1} circular_dependency`, `${org.cyc2} circular_dependency`, `${org.busy} excessive_changes`,
].sort();
const label = (row: { ci_id: string; anomaly_type: string }) => `${row.ci_id} ${row.anomaly_type}`;

type Row = {
  id: string; ci_id: string; ci_name: string; anomaly_type: string; severity: string; status: string;
  detected_at: Date; metrics: Record<string, number>; organization_id: string; ci_incarnation_id: string;
};
/** Owned rows of the given CIs, oldest first. */
const rows = async (...ciIds: string[]): Promise<Row[]> => (await sql.query(
  `SELECT * FROM anomalies WHERE ci_id = ANY($1::text[]) AND organization_id = ANY($2::uuid[])
   ORDER BY detected_at, id`, [ciIds, [A, B]])).rows;
const rowsOf = async (ciId: string, type: string) => (await rows(ciId)).filter(row => row.anomaly_type === type);
const onlyRow = async (ciId: string, type: string) => {
  const found = await rowsOf(ciId, type);
  expect(found).toHaveLength(1);
  return found[0]!;
};
const events = (): string[] => mockEmit.mock.calls.map(call => (call[2] as { conflict_id: string }).conflict_id);
const incarnationOf = async (ciId: string): Promise<string> =>
  (await cypher('MATCH (ci:CI {id:$ciId}) RETURN ci.incarnation_id AS id', { ciId })).records[0]!.get('id');

const plant = async (row: {
  ciId: string; org: string | null; incarnation: string | null; type?: string; status?: string; severity?: string;
  minutesAgo?: number;
}): Promise<string> => {
  const id = randomUUID();
  await sql.query(`INSERT INTO anomalies (id, ci_id, ci_name, anomaly_type, severity, confidence_score, detected_at,
      description, metrics, context, status, organization_id, ci_incarnation_id)
    VALUES ($1, $2, 'planted', $3, $4, 90, NOW() - ($5 * INTERVAL '1 minute'), 'planted', '{}', '{}', $6, $7, $8)`,
    [id, row.ciId, row.type ?? 'orphaned_ci', row.severity ?? 'low', row.minutesAgo ?? 1, row.status ?? 'detected',
      row.org, row.incarnation]);
  return id;
};
const stored = async (ids: string[]) =>
  (await sql.query('SELECT to_jsonb(a) AS row FROM anomalies a WHERE id = ANY($1::uuid[]) ORDER BY id', [ids])).rows;

const addChanges = async (ciId: string, org: string, count: number) => {
  await sql.query(`INSERT INTO ci_change_statistics (ci_id, total_changes) VALUES ($1, $2)
    ON CONFLICT (ci_id) DO NOTHING`, [ciId, count]);
  await sql.query(`INSERT INTO ci_change_history (ci_id, change_type, change_source, metadata, ci_incarnation_id, organization_id)
    SELECT $1, 'update', 'test', '{}'::jsonb, $2, $3 FROM generate_series(1, $4)`,
    [ciId, await incarnationOf(ciId), org, count]);
};

const GATE = 4194;
const until = async (done: () => Promise<boolean>) => {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (await done()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('condition not reached');
};
/** Sessions of this database waiting for an advisory lock, or for another transaction's row. */
const lockWaiters = async (event: 'advisory' | 'transactionid' = 'advisory'): Promise<number> => (await sql.query(
  `SELECT count(*)::int AS n FROM pg_stat_activity
   WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = $1`, [event])).rows[0].n;
/**
 * Holds every insert of an anomaly for `ciId` inside the inserting transaction while `during` runs, so that a second
 * writer of the same key meets the first one before it commits.
 */
const withInsertsHeld = async (ciId: string, during: () => Promise<void>) => {
  await sql.query(`CREATE OR REPLACE FUNCTION ao_gate_${RUN}() RETURNS trigger LANGUAGE plpgsql AS
    $f$ BEGIN PERFORM pg_advisory_xact_lock(${GATE}); RETURN NEW; END $f$`);
  await sql.query(`CREATE TRIGGER ao_gate_${RUN} BEFORE INSERT ON anomalies FOR EACH ROW
    WHEN (NEW.ci_id = '${ciId}') EXECUTE FUNCTION ao_gate_${RUN}()`);
  try {
    await sql.transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [GATE]);
      await during();
    });
  } finally {
    await sql.query(`DROP TRIGGER ao_gate_${RUN} ON anomalies`);
    await sql.query(`DROP FUNCTION ao_gate_${RUN}()`);
  }
};

let firstScan: Array<{ ci_id: string }>;
let firstEvents: string[];
let legacy: string[];
let legacyBefore: unknown[];

beforeAll(async () => {
  const node = (id: string, organization_id: string | null, extra: Record<string, unknown> = {}) => ({
    id, name: id, type: 'application', incarnation_id: randomUUID(), ...(organization_id ? { organization_id } : {}),
    ...extra,
  });
  const create = (nodes: Array<Record<string, unknown>>) =>
    cypher('UNWIND $nodes AS node CREATE (ci:CI) SET ci = node', { nodes });
  const link = (pairs: Array<[string, string]>) => cypher(
    `UNWIND $pairs AS pair MATCH (from {id: pair[0]}), (to {id: pair[1]}) CREATE (from)-[:DEPENDS_ON]->(to)`, { pairs });
  const age = (ids: string[]) => cypher(
    `MATCH (ci:CI) WHERE ci.id IN $ids SET ci.created_at = datetime() - duration({days: 8})`, { ids });
  const server = { ci_type: 'server' };

  // Far more numerous than every detector's LIMIT: CIs that cannot be attributed must not take the places of owned
  // ones, in whatever order the graph returns them.
  const range = (count: number, name: string) => Array.from({ length: count }, (_, i) => `${P}flood-${name}${i}`);
  const noOrg = range(1001, 'noorg');
  const noInc = range(1001, 'noinc');
  const noIncCycles = range(22, 'cycle');
  const noIncHubs = range(51, 'hub');
  const floodTargets = range(51, 'target');
  await create([
    ...noOrg.map(id => node(id, null, server)),
    ...[...noInc, ...noIncCycles, ...noIncHubs].map(id => ({ id, name: id, organization_id: A, ...server })),
    ...floodTargets.map(id => node(id, A)),
  ]);
  await age([...noOrg, ...noInc]);
  await link(noIncCycles.flatMap((id, i): Array<[string, string]> => [[id, noIncCycles[i % 2 ? i - 1 : i + 1]!]]));
  await link(noIncHubs.flatMap(hub => floodTargets.map((target): [string, string] => [hub, target])));

  for (const [org, ci] of [[A, a], [B, b]] as const) {
    await create([
      node(ci.lonely, org, server),
      ...[ci.hub, ci.cyc1, ci.cyc2, ci.busy, ...ci.calm, ...ci.targets].map(id => node(id, org)),
    ]);
    await age([ci.lonely]);
    await link([...ci.targets.map((target): [string, string] => [ci.hub, target]), [ci.cyc1, ci.cyc2], [ci.cyc2, ci.cyc1]]);
  }
  await create([
    node(half, A), node(splitA, A), node(splitB, B), node(shadowed, A), node(quiet, A), node(history, A),
    node(statuses, B),
    node(unowned[0]!, null, server), node(unowned[1]!, 'not-a-uuid', server),
    { id: unowned[2]!, name: unowned[2]!, organization_id: A, ...server },
    node(unowned[3]!, A, { ...server, incarnation_id: 'not-a-uuid' }),
  ]);
  await age(unowned);
  await cypher('CREATE (:Shadow {id:$id, organization_id:$org})', { id: `${P}shadow`, org: A });
  await link([
    // Hubs and `half` also point at another organization's CIs and at nodes that are not CIs: 56 and 60 edges,
    // of which 51 and 50 count.
    ...b.targets.slice(0, 5).map((target): [string, string] => [a.hub, target]),
    ...a.targets.slice(0, 50).map((target): [string, string] => [half, target]),
    ...b.targets.slice(0, 10).map((target): [string, string] => [half, target]),
    [half, `${P}shadow`],
    [splitA, splitB], [splitB, splitA],
    [shadowed, `${P}shadow`], [`${P}shadow`, shadowed],
  ]);

  for (const [org, ci, calmCount, busyCount] of [[A, a, 1, 20], [B, b, 2, 40]] as const) {
    for (const id of ci.calm) await addChanges(id, org, calmCount);
    await addChanges(ci.busy, org, busyCount);
  }
  // A reporting row another organization left under A's CI id must not name A's anomaly.
  await sql.query(`INSERT INTO cmdb.dim_ci (ci_id, ci_name, ci_type, ci_status, environment, organization_id)
    VALUES ($1, 'foreign-name', 'server', 'active', 'prod', $2)`, [a.busy, B]);

  legacy = [
    await plant({ ciId: a.lonely, org: null, incarnation: null, severity: 'medium' }),
    await plant({ ciId: a.lonely, org: null, incarnation: await incarnationOf(a.lonely), type: 'missing_required_attribute' }),
  ];
  legacyBefore = await stored(legacy);

  mockEmit.mockClear();
  firstScan = await engine.detectAnomalies();
  firstEvents = events();
}, 120_000);

afterAll(async () => {
  const like = [`${P}%`];
  for (const table of ['anomalies', 'ci_change_history', 'ci_change_statistics', 'ci_reconciliation_operations', 'cmdb.dim_ci']) {
    await sql.query(`DELETE FROM ${table} WHERE ci_id LIKE $1`, like);
  }
  await cypher('MATCH (n) WHERE n.id STARTS WITH $prefix DETACH DELETE n', { prefix: P });
});

it('gives each organization only its own anomalies in the recent, per-CI, statistics and health-metrics reads', async () => {
  for (const [org, own, other] of [[A, a, b], [B, b, a]] as const) {
    const recent = await get(org, '/anomalies/recent?limit=1000');
    expect(recent.body.data.map(label).sort()).toEqual(expected(own));
    expect((await get(org, '/anomalies/stats')).body.data.total).toBe(6);
    for (const ciId of detected(own)) {
      const types = expected(own).filter(entry => entry.startsWith(`${ciId} `));
      const perCI = await get(org, `/anomalies/ci/${ciId}`);
      expect(perCI.body.data.map(label).sort()).toEqual(types);
      expect((await health(org, ciId)).body.data).toHaveLength(types.length);
    }
    for (const ciId of detected(other)) {
      expect((await get(org, `/anomalies/ci/${ciId}`)).status).toBe(404);
      expect((await health(org, ciId)).status).toBe(404);
    }
  }
});

it('stamps every detector row with the organization and incarnation of its CI node', async () => {
  for (const [org, own] of [[A, a], [B, b]] as const) {
    const found = await rows(...detected(own));
    expect(found.map(label).sort()).toEqual(expected(own));
    for (const row of found) {
      expect({ organization: row.organization_id, incarnation: row.ci_incarnation_id })
        .toEqual({ organization: org, incarnation: await incarnationOf(row.ci_id) });
    }
  }
});

it('stores no anomaly for a CI without a proven organization and incarnation', async () => {
  // The scan does not report one either: it never reaches the store, whose column types would merely reject some.
  expect(firstScan.filter(anomaly => unowned.includes(anomaly.ci_id) || anomaly.ci_id.startsWith(`${P}flood-`)))
    .toEqual([]);
  const found = await sql.query('SELECT ci_id FROM anomalies WHERE ci_id = ANY($1::text[]) OR ci_id LIKE $2',
    [unowned, `${P}flood-%`]);
  expect(found.rows).toEqual([]);
});

it('computes change statistics within each organization separately', async () => {
  const own = await onlyRow(a.busy, 'excessive_changes');
  expect(own.metrics['actual_value']).toBe(20);
  expect(own.metrics['expected_value']).toBeCloseTo(26 / 7, 8);
  expect(own.ci_name).toBe(a.busy);
  const other = await onlyRow(b.busy, 'excessive_changes');
  expect(other.metrics['actual_value']).toBe(40);
  expect(other.metrics['expected_value']).toBeCloseTo(78 / 20, 8);
});

it('counts dependencies and finds cycles only among CIs of the same organization', async () => {
  expect((await onlyRow(a.hub, 'unusual_dependency_count')).metrics['actual_value']).toBe(51);
  expect(await rows(...controls)).toEqual([]);
});

it('keeps one open row per key on a repeated scan and announces a row only when it is new', async () => {
  const all = [...detected(a), ...detected(b)];
  const before = await rows(...all);
  const notable = before.filter(row => row.severity === 'high' || row.severity === 'critical').map(row => row.id);
  expect(notable).toHaveLength(5);
  expect(firstEvents.filter(id => before.some(row => row.id === id)).sort()).toEqual(notable.sort());

  const investigating = await onlyRow(a.cyc1, 'circular_dependency');
  expect((await patch(A, investigating.id, 'investigating')).status).toBe(200);
  await cypher('MATCH (ci:CI {id:$id}) SET ci.name = $name', { id: a.hub, name: 'renamed hub' });
  await addChanges(b.busy, B, 1);
  mockEmit.mockClear();
  await engine.detectAnomalies();

  const after = await rows(...all);
  expect(after.map(row => row.id).sort()).toEqual(before.map(row => row.id).sort());
  for (const row of after) {
    expect(row.detected_at.getTime()).toBeGreaterThan(before.find(old => old.id === row.id)!.detected_at.getTime());
  }
  expect((await onlyRow(a.cyc1, 'circular_dependency')).status).toBe('investigating');
  expect((await onlyRow(a.hub, 'unusual_dependency_count')).ci_name).toBe('renamed hub');
  expect((await onlyRow(b.busy, 'excessive_changes')).metrics['actual_value']).toBe(41);
  expect(events()).toEqual([]);
});

it('keeps one open row per key when two scans run at once', async () => {
  await sql.query('DELETE FROM anomalies WHERE ci_id = $1', [a.cyc2]);
  mockEmit.mockClear();
  let scans!: Promise<unknown>;
  await withInsertsHeld(a.cyc2, async () => {
    scans = Promise.all([engine.detectAnomalies(), engine.detectAnomalies()]);
    await until(async () => await lockWaiters() >= 2);
  });
  await scans;

  const row = await onlyRow(a.cyc2, 'circular_dependency');
  expect(events()).toEqual([row.id]);
});

it('announces an open row only when it rises to high or critical', async () => {
  const cycle = await onlyRow(b.cyc1, 'circular_dependency');
  const changes = await onlyRow(b.busy, 'excessive_changes');
  const orphan = await onlyRow(b.lonely, 'orphaned_ci');
  const rescanFrom = async (id: string, severity: string) => {
    await sql.query('UPDATE anomalies SET severity = $2 WHERE id = $1', [id, severity]);
    mockEmit.mockClear();
    await engine.detectAnomalies();
    return { events: events(), severity: (await sql.query('SELECT severity FROM anomalies WHERE id = $1', [id])).rows[0].severity };
  };

  expect(await rescanFrom(cycle.id, 'medium')).toEqual({ events: [cycle.id], severity: 'high' });
  expect(await rescanFrom(cycle.id, 'low')).toEqual({ events: [cycle.id], severity: 'high' });
  expect(await rescanFrom(cycle.id, 'critical')).toEqual({ events: [], severity: 'high' });
  expect(await rescanFrom(changes.id, 'high')).toEqual({ events: [changes.id], severity: 'critical' });
  expect(await rescanFrom(changes.id, 'medium')).toEqual({ events: [changes.id], severity: 'critical' });
  // A rise that stays below high is not announced.
  expect(await rescanFrom(orphan.id, 'low')).toEqual({ events: [], severity: 'medium' });

  // The rise is measured from the severity a concurrent transaction commits, not from an earlier snapshot.
  mockEmit.mockClear();
  let scan!: Promise<unknown>;
  await sql.transaction(async client => {
    await client.query("UPDATE anomalies SET severity = 'low' WHERE id = $1", [cycle.id]);
    scan = engine.detectAnomalies();
    await until(async () => await lockWaiters('transactionid') >= 1);
  });
  await scan;
  expect(events()).toEqual([cycle.id]);
});

it('refuses to investigate a closed anomaly while another open one has the same key', async () => {
  const old = await onlyRow(b.lonely, 'orphaned_ci');
  expect((await patch(B, old.id, 'resolved')).status).toBe(200);
  // No other open row of this type: the resolved one may be reopened, the open missing-attribute row notwithstanding.
  expect((await patch(B, old.id, 'investigating')).status).toBe(200);
  expect((await patch(B, old.id, 'resolved')).status).toBe(200);
  await engine.detectAnomalies();
  const [, current] = await rowsOf(b.lonely, 'orphaned_ci');
  const before = await stored([old.id, current!.id]);

  const refused = await patch(B, old.id, 'investigating');
  expect(refused.status).toBe(409);
  expect(refused.body).toEqual({ success: false, error: 'Conflict' });
  expect(await stored([old.id, current!.id])).toEqual(before);
  expect((await patch(B, current!.id, 'investigating')).status).toBe(200);
  // An investigating row is open too.
  expect((await patch(B, old.id, 'investigating')).status).toBe(409);
  expect((await patch(B, old.id, 'false_positive')).status).toBe(200);
});

it('does not let a scan and a concurrent investigate request open two rows', async () => {
  const old = await onlyRow(b.hub, 'unusual_dependency_count');
  expect((await patch(B, old.id, 'resolved')).status).toBe(200);
  let scan!: Promise<unknown>;
  let reopen!: Promise<request.Response>;
  await withInsertsHeld(b.hub, async () => {
    scan = engine.detectAnomalies();
    await until(async () => await lockWaiters() >= 1);
    let settled = false;
    reopen = patch(B, old.id, 'investigating').then(response => { settled = true; return response; });
    await until(async () => settled || await lockWaiters() >= 2);
  });
  await scan;

  expect((await reopen).status).toBe(409);
  expect((await rowsOf(b.hub, 'unusual_dependency_count')).map(row => row.status)).toEqual(['resolved', 'detected']);
});

it('ignores rows of another organization that share a CI, incarnation and type', async () => {
  const own = await onlyRow(a.cyc1, 'circular_dependency');
  await sql.query('DELETE FROM anomalies WHERE id = $1', [own.id]);
  const key = { ciId: a.cyc1, org: B, incarnation: own.ci_incarnation_id, type: 'circular_dependency' };
  const foreign = [await plant(key), await plant({ ...key, status: 'false_positive' })];
  const before = await stored(foreign);

  await engine.detectAnomalies();

  const fresh = (await rows(a.cyc1)).filter(row => row.organization_id === A);
  expect(fresh.map(row => row.status)).toEqual(['detected']);
  expect(await stored(foreign)).toEqual(before);
  // Another organization's open row does not stand in the way of reopening A's own.
  expect((await patch(A, fresh[0]!.id, 'resolved')).status).toBe(200);
  expect((await patch(A, fresh[0]!.id, 'investigating')).status).toBe(200);
});

it('opens a new row after a resolved anomaly and none of a type marked false positive', async () => {
  const first = await onlyRow(a.lonely, 'orphaned_ci');
  expect((await patch(A, first.id, 'resolved')).status).toBe(200);
  const resolved = await stored([first.id]);
  await engine.detectAnomalies();
  const [, second] = await rowsOf(a.lonely, 'orphaned_ci');
  expect(second).toMatchObject({ status: 'detected' });
  expect(await stored([first.id])).toEqual(resolved);

  expect((await patch(A, second!.id, 'false_positive')).status).toBe(200);
  await sql.query("DELETE FROM anomalies WHERE ci_id = $1 AND anomaly_type = 'missing_required_attribute' AND organization_id = $2",
    [a.lonely, A]);
  await engine.detectAnomalies();
  expect((await rowsOf(a.lonely, 'orphaned_ci')).map(row => row.status)).toEqual(['resolved', 'false_positive']);
  expect((await onlyRow(a.lonely, 'missing_required_attribute')).status).toBe('detected');

  // Only false_positive suppresses: a confirmed or ignored row is closed and a still-detected anomaly opens a new one.
  for (const [ciId, closed] of [[a.cyc2, 'confirmed'], [a.hub, 'ignored']] as const) {
    const [open] = await rows(ciId);
    expect((await patch(A, open!.id, closed)).status).toBe(200);
    await engine.detectAnomalies();
    expect((await rows(ciId)).map(row => row.status)).toEqual([closed, 'detected']);
  }
});

it('keeps rows without an organization invisible and unchanged', async () => {
  expect(await stored(legacy)).toEqual(legacyBefore);
  const reads = [
    await get(A, '/anomalies/recent?status=all&limit=1000'),
    await get(A, `/anomalies/ci/${a.lonely}?limit=500`),
  ];
  for (const read of reads) {
    expect(read.status).toBe(200);
    expect(read.body.data.filter((row: { id: string }) => legacy.includes(row.id))).toEqual([]);
  }
  const ownedBy = async (...ciIds: string[]) => (await rows(...ciIds)).filter(row => row.organization_id === A).length;
  expect((await health(A, a.lonely)).body.data).toHaveLength(await ownedBy(a.lonely));
  expect((await get(A, '/anomalies/stats')).body.data.total).toBe(await ownedBy(...detected(a)));
  for (const id of legacy) expect((await patch(A, id, 'resolved')).status).toBe(404);
  expect(await stored(legacy)).toEqual(legacyBefore);
});

it('shows nothing of a deleted CI to the one re-created under its id', async () => {
  const oldRows = await rows(a.lonely);
  expect(oldRows.map(row => row.status)).toEqual(expect.arrayContaining(['resolved', 'false_positive', 'detected']));
  const oldIds = oldRows.map(row => row.id);
  const before = await stored(oldIds);
  await cypher('MATCH (ci:CI {id:$id}) DETACH DELETE ci', { id: a.lonely });
  await cypher(`CREATE (:CI {id:$id, name:$id, ci_type:'server', organization_id:$org, incarnation_id:$incarnation,
    created_at: datetime() - duration({days: 8})})`, { id: a.lonely, org: A, incarnation: randomUUID() });

  expect((await get(A, `/anomalies/ci/${a.lonely}`)).body.data).toEqual([]);
  expect((await health(A, a.lonely)).body.data).toEqual([]);
  expect((await get(A, '/anomalies/recent?status=all&limit=1000')).body.data
    .filter((row: { ci_id: string }) => row.ci_id === a.lonely)).toEqual([]);

  await engine.detectAnomalies();

  const incarnation = await incarnationOf(a.lonely);
  const fresh = (await rows(a.lonely)).filter(row => row.ci_incarnation_id === incarnation);
  expect(fresh.map(row => row.anomaly_type).sort()).toEqual(['missing_required_attribute', 'orphaned_ci']);
  const perCI = (await get(A, `/anomalies/ci/${a.lonely}`)).body.data;
  expect(perCI.map((row: { id: string }) => row.id).sort()).toEqual(fresh.map(row => row.id).sort());
  expect((await health(A, a.lonely)).body.data).toHaveLength(2);
  expect(await stored(oldIds)).toEqual(before);
});

it('answers health metrics from the rows of the CI itself and not found for a foreign or unknown CI', async () => {
  const day = 24 * 60;
  const incarnation = await incarnationOf(quiet);
  const planted = { ciId: quiet, org: A, incarnation };
  const yesterday = await plant({ ...planted, minutesAgo: day, status: 'resolved' });
  const older = await plant({ ...planted, minutesAgo: 8 * day });
  await plant({ ...planted, org: B });
  await plant({ ...planted, incarnation: randomUUID() });
  const at = async (id: string) =>
    (await sql.query('SELECT detected_at FROM anomalies WHERE id = $1', [id])).rows[0].detected_at.toISOString();
  const ago = (days: number) => new Date(Date.now() - days * day * 60_000).toISOString();
  const lastSevenDays = [{ timestamp: await at(yesterday), status: 'resolved' }];

  const own = await health(A, quiet);
  expect(own.status).toBe(200);
  expect(own.body.data).toEqual(lastSevenDays);
  expect((await health(A, quiet, `?start_date=${ago(10)}`)).body.data)
    .toEqual([{ timestamp: await at(older), status: 'detected' }, ...lastSevenDays]);
  expect((await health(A, quiet, `?start_date=${ago(10)}&end_date=${ago(2)}`)).body.data)
    .toEqual([{ timestamp: await at(older), status: 'detected' }]);
  expect((await health(A, quiet, `?start_date=${ago(89)}`)).status).toBe(200);
  expect((await health(A, quiet, `?start_date=${ago(91)}`)).status).toBe(400);
  expect((await health(A, quiet, `?start_date=${ago(1)}&end_date=${ago(2)}`)).status).toBe(400);

  // The newest 1000 rows of the range, oldest first.
  await sql.query(`INSERT INTO anomalies (id, ci_id, anomaly_type, severity, confidence_score, detected_at, status,
      organization_id, ci_incarnation_id)
    SELECT gen_random_uuid(), $1, 'orphaned_ci', 'low', 90, $4::timestamptz - (g * INTERVAL '1 second'), 'resolved', $2, $3
    FROM generate_series(1, 1001) AS g`, [history, A, await incarnationOf(history), ago(1)]);
  const newest = (await sql.query(
    'SELECT detected_at FROM anomalies WHERE ci_id = $1 ORDER BY detected_at DESC LIMIT 1000', [history]))
    .rows.map(row => row.detected_at.toISOString()).reverse();
  expect((await health(A, history)).body.data.map((row: { timestamp: string }) => row.timestamp)).toEqual(newest);

  const unknown = await health(A, `${P}never-created`);
  expect(unknown.status).toBe(404);
  expect(unknown.body).toEqual({ success: false, error: 'Not Found', message: 'CI not found' });
  for (const ciId of [b.busy, unowned[2]!]) {
    const refused = await health(A, ciId);
    expect({ status: refused.status, body: refused.body }).toEqual({ status: 404, body: unknown.body });
  }

  // An own CI whose graph write is still pending is temporarily unavailable, whether or not the node exists yet.
  for (const ciId of [quiet, `${P}never-created`]) {
    const operation = randomUUID();
    await sql.query(`INSERT INTO ci_reconciliation_operations
      (id, group_id, organization_id, ci_id, origin, operation, graph_effect, state, actor, epoch, lease_expires_at)
      VALUES ($1, $1, $2, $3, 'api', 'update', true, 'pending', 'test', 1, now())`, [operation, A, ciId]);
    try {
      const gap = await health(A, ciId);
      expect(gap.status).toBe(409);
      expect(gap.body).toEqual({ success: false, error: 'Conflict', message: 'CI is temporarily unavailable' });
    } finally {
      await sql.query('DELETE FROM ci_reconciliation_operations WHERE id = $1', [operation]);
    }
  }
});

it('lists the requested status, and detected and investigating without one', async () => {
  const incarnation = await incarnationOf(statuses);
  const planted = new Map<string, string>();
  const newestFirst = ['resolved', 'detected', 'investigating', 'confirmed', 'false_positive', 'ignored'];
  for (const [index, status] of newestFirst.entries()) {
    planted.set(status, await plant({ ciId: statuses, org: B, incarnation, status, minutesAgo: index + 1 }));
  }
  const listed = async (query: string) => {
    const response = await get(B, `/anomalies/recent${query}`);
    expect(response.status).toBe(200);
    return response.body.data.filter((row: { ci_id: string }) => row.ci_id === statuses)
      .map((row: { id: string }) => row.id);
  };

  for (const status of newestFirst) {
    expect(await listed(`?status=${status}&limit=1000`)).toEqual([planted.get(status)]);
  }
  expect(await listed('?status=all&limit=1000')).toEqual(newestFirst.map(status => planted.get(status)));
  expect(await listed('?limit=1000')).toEqual([planted.get('detected'), planted.get('investigating')]);
  // The limit counts matching rows, not rows filtered afterwards.
  expect(await listed('?status=ignored&limit=1')).toEqual([planted.get('ignored')]);
  expect((await get(B, '/anomalies/recent?status=closed')).status).toBe(400);
});

it('refuses manual detection for every organization', async () => {
  const count = async () => (await sql.query('SELECT count(*)::int AS n FROM anomalies')).rows[0].n;
  const before = await count();
  for (const org of [A, B]) {
    expect((await request(app).post('/api/v1/anomalies/detect').set(auth(org))).status).toBe(403);
  }
  expect(await count()).toBe(before);
});

it('stores the anomaly of a CI whose name exceeds the column, cut to 500 characters, and of a CI without one', async () => {
  const long = `${P}a-long`;
  const nameless = `${P}a-nameless`;
  // The 500th character lies outside the basic plane: it is kept whole, as the column counts characters.
  const kept = `${'n'.repeat(499)}\u{1F5A5}`;
  await cypher(`CREATE (:CI {id:$long, name:$name, ci_type:'server', organization_id:$org, incarnation_id:$first}),
    (:CI {id:$nameless, ci_type:'server', organization_id:$org, incarnation_id:$second})`,
  { long, name: `${kept}tail`, nameless, org: A, first: randomUUID(), second: randomUUID() });
  try {
    await engine.detectAnomalies();

    expect((await onlyRow(long, 'missing_required_attribute')).ci_name).toBe(kept);
    expect((await onlyRow(nameless, 'missing_required_attribute')).ci_name).toBeNull();
  } finally {
    await cypher('MATCH (ci:CI) WHERE ci.id IN $ids DETACH DELETE ci', { ids: [long, nameless] });
  }
});

it('keeps storing other anomalies when one cannot be stored or announced', async () => {
  await sql.query('DELETE FROM anomalies WHERE ci_id = ANY($1::text[])', [[a.busy, b.cyc1, b.cyc2, b.lonely]]);
  await sql.query(`CREATE FUNCTION ao_refuse_${RUN}() RETURNS trigger LANGUAGE plpgsql AS
    $f$ BEGIN RAISE EXCEPTION 'refused by the test'; END $f$`);
  await sql.query(`CREATE TRIGGER ao_refuse_${RUN} BEFORE INSERT ON anomalies FOR EACH ROW
    WHEN (NEW.ci_id = '${a.busy}') EXECUTE FUNCTION ao_refuse_${RUN}()`);
  mockEmit.mockRejectedValueOnce(new Error('broker unavailable'));
  const logged = jest.spyOn(logger, 'error');
  try {
    // Change-frequency anomalies are stored first, so A's refused row precedes every row asserted below.
    await engine.detectAnomalies();
  } finally {
    await sql.query(`DROP TRIGGER ao_refuse_${RUN} ON anomalies`);
    await sql.query(`DROP FUNCTION ao_refuse_${RUN}()`);
  }

  expect(logged).toHaveBeenCalledWith('Anomaly could not be stored or announced',
    expect.objectContaining({ ci_id: a.busy, anomaly_type: 'excessive_changes', error_code: 'P0001' }));

  expect(await rows(a.busy)).toEqual([]);
  // The first announcement fails; the second cycle row, and the rows stored after it, are unaffected.
  const cycles = [await onlyRow(b.cyc1, 'circular_dependency'), await onlyRow(b.cyc2, 'circular_dependency')];
  expect(events().sort()).toEqual(cycles.map(row => row.id).sort());
  expect((await rows(b.lonely)).map(row => row.anomaly_type).sort())
    .toEqual(['missing_required_attribute', 'orphaned_ci']);
});

it('reopens an anomaly although an earlier incarnation of the CI still has an open one of its type', async () => {
  const key = { ciId: quiet, org: A, type: 'unusual_dependency_count' };
  const earlier = await plant({ ...key, incarnation: randomUUID() });
  const current = await plant({ ...key, incarnation: await incarnationOf(quiet), status: 'resolved' });
  const before = await stored([earlier]);

  expect((await patch(A, current, 'investigating')).status).toBe(200);
  expect(await stored([earlier])).toEqual(before);
});

it('keeps the cycle anomalies of other organizations when one organization\'s cycle search times out', async () => {
  // Sorts before every random organization id, so this organization is searched first.
  const dense = `00000000-0000-4000-8000-${RUN}0000`;
  // Acyclic, so LIMIT never ends the search early, with more paths than any server walks within the time limit.
  // No CI reaches the dependency-count threshold.
  const nodes = Array.from({ length: 120 }, (_, i) => ({
    id: `${P}dense${i}`, organization_id: dense, incarnation_id: randomUUID(),
  }));
  const pairs = nodes.flatMap((from, i) => nodes.slice(i + 1, i + 51).map(to => [from.id, to.id]));
  await cypher('UNWIND $nodes AS node CREATE (ci:CI) SET ci = node', { nodes });
  const logged = jest.spyOn(logger, 'error');
  try {
    await cypher(
      'UNWIND $pairs AS pair MATCH (from:CI {id: pair[0]}), (to:CI {id: pair[1]}) CREATE (from)-[:DEPENDS_ON]->(to)',
      { pairs });
    const cycles = [a.cyc1, a.cyc2, b.cyc1, b.cyc2];
    await sql.query('DELETE FROM anomalies WHERE ci_id = ANY($1::text[])', [cycles]);

    await engine.detectAnomalies();

    for (const ciId of cycles) await onlyRow(ciId, 'circular_dependency');
    expect(logged).toHaveBeenCalledWith('Anomaly detector failed', expect.objectContaining({
      anomaly_type: 'circular_dependency', organization_id: dense,
      error_code: expect.stringContaining('TransactionTimedOut'),
    }));
  } finally {
    await cypher('MATCH (ci:CI {organization_id: $dense}) DETACH DELETE ci', { dense });
  }
}, 30_000);

it('loses only the results of the detector whose graph query fails, whichever query it is', async () => {
  const owned = [...detected(a), ...detected(b)];
  /** One scan from an empty table in which the graph query number `failAt` is rejected. */
  const scanFailing = async (failAt: number) => {
    await sql.query('DELETE FROM anomalies WHERE ci_id = ANY($1::text[]) AND organization_id IS NOT NULL', [owned]);
    const open = graph.getSession.bind(graph);
    let queries = 0;
    const faulty = jest.spyOn(graph, 'getSession').mockImplementation((...args) => {
      const session = open(...args);
      const run = session.run.bind(session);
      session.run = ((...query: Parameters<typeof run>) =>
        queries++ === failAt ? Promise.reject(new Error('refused by the test')) : run(...query)) as typeof run;
      return session;
    });
    try {
      await engine.detectAnomalies();
    } finally {
      faulty.mockRestore();
    }
    return { queries, found: (await rows(...owned)).map(label).sort() };
  };
  const typeOf = (entry: string) => entry.split(' ')[1]!;

  const control = await scanFailing(-1);
  const lostTypes = new Set<string>();
  for (let failAt = 0; failAt < control.queries; failAt++) {
    const { found } = await scanFailing(failAt);
    const lost = control.found.filter(entry => !found.includes(entry));
    expect(found).toEqual(control.found.filter(entry => !lost.includes(entry)));
    expect(new Set(lost.map(typeOf)).size).toBeLessThanOrEqual(1);
    lost.forEach(entry => lostTypes.add(typeOf(entry)));
  }
  // Every detector had a query fail, so none of the above held only because the fault reached no detector.
  expect([...lostTypes].sort()).toEqual([...new Set(control.found.map(typeOf))].sort());
  expect(lostTypes.size).toBe(5);
});
