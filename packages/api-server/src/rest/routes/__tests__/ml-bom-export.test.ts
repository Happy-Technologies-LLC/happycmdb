// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3637: GET /api/v1/ai/ml-bom through the real RestAPIServer (its mounts and authentication), router, admission
 * gate, journal-gap fence and controller; only the stores are faked. The fake graph applies a predicate only when the statement contains it, so a
 * dropped predicate shows. Every BOM is validated against the published CycloneDX 1.7 schema (src/schemas/cyclonedx-1.7).
 */
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import express from 'express';
import neo4j from 'neo4j-driver';
import request from 'supertest';

// Placeholder config so loadConfig() validates; no Neo4j/Redis/PostgreSQL server is contacted.
// The signing secret is generated per run in memory; no literal credential.
Object.assign(process.env, {
  JWT_SECRET: randomBytes(32).toString('hex'),
  NEO4J_URI: 'bolt://127.0.0.1:1', NEO4J_USERNAME: 'unused', NEO4J_PASSWORD: 'unused',
  POSTGRES_HOST: '127.0.0.1', POSTGRES_DB: 'unused', POSTGRES_USER: 'unused', POSTGRES_PASSWORD: 'unused',
  REDIS_HOST: '127.0.0.1', KAFKA_CLIENT_ID: 'unused', KAFKA_GROUP_ID: 'unused',
});

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

type Props = Record<string, unknown>;
const nodes: Props[] = [];
/** The journal's pending or failed operations. */
const unsettled: Array<{ organizationId: string; ciId: string }> = [];
let graphReads = 0;
let holdGraph: Promise<void> | undefined;

function graphRead(cypher: string, params: Props) {
  let rows = nodes.slice();
  if (cypher.includes('ci.organization_id = $organizationId')) {
    rows = rows.filter(ci => ci['organization_id'] === params['organizationId']);
  }
  if (cypher.includes('ci.type IN $types')) rows = rows.filter(ci => (params['types'] as string[]).includes(String(ci['type'])));
  if (cypher.includes('ORDER BY ci.type, ci.id')) {
    const key = (ci: Props) => `${String(ci['type'])}\u0000${String(ci['id'])}`;
    rows.sort((a, b) => (key(a) < key(b) ? -1 : 1));
  }
  if (cypher.includes('LIMIT $limit')) rows = rows.slice(0, neo4j.integer.toNumber(params['limit'] as never));
  return { records: rows.map(properties => ({ get: () => ({ properties }) })) };
}

jest.mock('@cmdb/database', () => ({
  ADMISSION_LOCK_KEY: 'unused',
  getNeo4jClient: () => ({
    getSession: () => ({
      run: async (cypher: string, params: Props) => {
        graphReads++;
        await holdGraph;
        return graphRead(cypher, params);
      },
      close: async () => undefined,
    }),
  }),
  getPostgresClient: () => ({
    pool: {
      // readCIList's snapshot of the organization's journal.
      query: async ({ values }: { values: [string, number] }) => ({
        rows: [{ epoch: '1', pending: unsettled.filter(op => op.organizationId === values[0]).map(op => op.ciId) }],
      }),
    },
  }),
  // Stores other routers of the server ask for when they load; no request here reaches them.
  getAuditService: () => ({}),
  getUnifiedCredentialService: () => ({}),
  getCredentialSetService: () => ({}),
  getRedisClient: () => ({ getConnection: () => ({}) }),
}));
// The job queue routes and the rate limiter need Redis at load.
jest.mock('../jobs.routes', () => ({ __esModule: true, default: jest.requireActual('express').Router() }));
jest.mock('../../../middleware/rate-limit.middleware', () => {
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  return { RateLimitMiddleware: function RateLimitMiddleware() { return new Proxy({}, { get: () => () => pass }); } };
});

// bcrypt's native binding is only used for password login, which token verification never calls.
jest.mock('bcrypt', () => ({}));

const USERS: Record<string, { _id: string; _username: string; _role: string; _enabled: boolean; _organizationId?: string }> = {
  'user-a': { _id: 'user-a', _username: 'alice', _role: 'viewer', _enabled: true, _organizationId: ORG_A },
  'user-none': { _id: 'user-none', _username: 'nora', _role: 'admin', _enabled: true },
};
jest.mock('../../../auth/neo4j-auth.repository', () => ({
  Neo4jAuthRepository: jest.fn(() => ({
    findUserById: async (userId: string) => USERS[userId] ?? null,
    findApiKeyByKey: async () => null,
    updateApiKeyLastUsed: async () => undefined,
  })),
}));

// Imported after mocks are registered (jest hoists jest.mock).
import { loadConfig } from '@cmdb/common';
import { JWTService } from '../../../auth/jwt.service';
import { RestAPIServer } from '../../server';

const schema = (name: string): object =>
  JSON.parse(readFileSync(join(__dirname, '../../../schemas/cyclonedx-1.7', `${name}.schema.json`), 'utf8')) as object;
// strict: false, because the published schema carries annotation keywords (meta:enum, deprecated) Ajv does not know.
const ajv = new Ajv({ strict: false, allErrors: true });
addFormats(ajv);
// Not in ajv-formats; the fields that carry them are never exported, and the exact component assertions show it.
ajv.addFormat('idn-email', true);
ajv.addFormat('iri-reference', true);
for (const name of ['spdx', 'jsf-0.82', 'cryptography-defs']) ajv.addSchema(schema(name));
const validate = ajv.compile(schema('bom-1.7'));
const violations = (bom: unknown) => (validate(bom) ? [] : validate.errors);

const jwt = new JWTService(loadConfig().auth.jwt);
const bearer = (userId: string, organizationId?: string) => ({
  Authorization: `Bearer ${jwt.generateAccessToken(userId, USERS[userId]!._username, 'viewer', organizationId, 0, Math.floor(Date.now() / 1000))}`,
});
const AS_A = bearer('user-a', ORG_A);

let arrivals = 0;
const app = express();
app.use((_req, _res, next) => { arrivals++; next(); });
app.use(new RestAPIServer().getApp());
const exportBom = (headers: Record<string, string> = AS_A, query = '') =>
  request(app).get(`/api/v1/ai/ml-bom${query}`).set(headers);

const seed = (id: string, type: string, extra: Props = {}, organizationId = ORG_A) =>
  nodes.push({ id, type, name: `name of ${id}`, organization_id: organizationId, ...extra });

const DIGEST = 'a1'.repeat(32);
const FULL_MODEL = {
  model_id: 'org/model-large', profile: 'chat', model_version: '2.1.0', weights_hash: `sha256:${DIGEST}`,
  framework: 'pytorch', inference_runtime: 'vllm', lifecycle: 'live', authoritative_source: 'cyclonedx-ml-bom',
};
const FULL_DATASET = {
  dataset_id: 'corpus-1', dataset_version: '2026-01', lifecycle: 'retired', authoritative_source: 'cyclonedx-ml-bom',
};
const property = (field: string, value: string) => ({ name: `happycmdb:${field}`, value });

beforeEach(() => {
  nodes.length = 0;
  unsettled.length = 0;
  graphReads = 0;
  arrivals = 0;
  holdGraph = undefined;
});

describe('GET /api/v1/ai/ml-bom', () => {
  it('exports a full model and a full retired dataset as a CycloneDX 1.7 BOM, ordered by type then id', async () => {
    seed('ai_model_2', 'ai-model', { model_id: 'org/model-small', profile: 'embed' });
    seed('ai_model_1', 'ai-model', FULL_MODEL);
    seed('ai_dataset_1', 'ai-dataset', FULL_DATASET);
    const before = Date.now();

    const res = await exportBom();

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/vnd.cyclonedx+json; version=1.7');
    const bom = res.body;
    expect(violations(bom)).toEqual([]);
    expect(bom).toEqual({
      bomFormat: 'CycloneDX',
      specVersion: '1.7',
      serialNumber: expect.stringMatching(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
      version: 1,
      metadata: { timestamp: expect.any(String) },
      components: [
        {
          type: 'data', 'bom-ref': 'ai_dataset_1', name: 'name of ai_dataset_1', version: '2026-01',
          properties: [
            property('dataset_id', 'corpus-1'), property('lifecycle', 'retired'),
            property('authoritative_source', 'cyclonedx-ml-bom'),
          ],
        },
        {
          type: 'machine-learning-model', 'bom-ref': 'ai_model_1', name: 'org/model-large', version: '2.1.0',
          hashes: [{ alg: 'SHA-256', content: DIGEST }],
          properties: [
            property('profile', 'chat'), property('framework', 'pytorch'), property('inference_runtime', 'vllm'),
            property('lifecycle', 'live'), property('authoritative_source', 'cyclonedx-ml-bom'),
          ],
        },
        {
          type: 'machine-learning-model', 'bom-ref': 'ai_model_2', name: 'org/model-small',
          properties: [property('profile', 'embed')],
        },
      ],
    });
    expect(Date.parse(bom.metadata.timestamp)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(bom.metadata.timestamp)).toBeLessThanOrEqual(Date.now());
  });

  it('omits blank and non-string values instead of emitting or inventing them', async () => {
    seed('ai_model_1', 'ai-model', {
      model_id: 'm', profile: '', model_version: '   ', framework: 7, inference_runtime: null, lifecycle: ['live'],
    });
    seed('ai_dataset_1', 'ai-dataset', { dataset_version: '' });

    const bom = (await exportBom()).body;

    expect(violations(bom)).toEqual([]);
    expect(bom.components).toEqual([
      { type: 'data', 'bom-ref': 'ai_dataset_1', name: 'name of ai_dataset_1' },
      { type: 'machine-learning-model', 'bom-ref': 'ai_model_1', name: 'm' },
    ]);
  });

  it.each([
    ['uppercase hex', `sha256:${'A1'.repeat(32)}`],
    ['no algorithm prefix', DIGEST],
    ['a short digest', `sha256:${'a'.repeat(63)}`],
    ['a long digest', `sha256:${'a'.repeat(65)}`],
    ['text before the digest form', `x sha256:${DIGEST}`],
    ['another algorithm', `sha512:${DIGEST}`],
  ])('omits a weights_hash with %s', async (_name, weightsHash) => {
    seed('ai_model_1', 'ai-model', { model_id: 'm', weights_hash: weightsHash });

    const bom = (await exportBom()).body;

    expect(violations(bom)).toEqual([]);
    expect(bom.components).toEqual([{ type: 'machine-learning-model', 'bom-ref': 'ai_model_1', name: 'm' }]);
  });

  it('carries a version at the CycloneDX length bound and omits a longer one', async () => {
    seed('ai_dataset_1', 'ai-dataset', { dataset_version: 'v'.repeat(1024) });
    seed('ai_dataset_2', 'ai-dataset', { dataset_version: 'v'.repeat(1025) });

    const bom = (await exportBom()).body;

    expect(violations(bom)).toEqual([]);
    expect(bom.components.map((c: Props) => c['version'])).toEqual(['v'.repeat(1024), undefined]);
  });

  it('omits components for an organization with no AI models or datasets', async () => {
    const bom = (await exportBom()).body;

    expect(violations(bom)).toEqual([]);
    expect(bom).not.toHaveProperty('components');
  });

  it('exports only ai-model and ai-dataset CIs', async () => {
    seed('ai_model_1', 'ai-model', { model_id: 'm' });
    for (const type of ['agent-release', 'mcp-server', 'ai-agent', 'cell', 'ai-deployment', 'server']) {
      seed(`ci_${type}`, type, { model_id: 'not-a-model' });
    }

    const bom = (await exportBom()).body;

    expect(bom.components.map((c: Props) => c['bom-ref'])).toEqual(['ai_model_1']);
  });

  it("exports only the token's organization, whatever the query names", async () => {
    seed('ai_model_a', 'ai-model', { model_id: 'mine' });
    seed('ai_model_b', 'ai-model', { model_id: 'theirs' }, ORG_B);
    seed('ai_dataset_b', 'ai-dataset', {}, ORG_B);

    const res = await exportBom(AS_A, `?organization_id=${ORG_B}`);

    expect(res.status).toBe(200);
    const bom = res.body;
    expect(bom.components.map((c: Props) => c['bom-ref'])).toEqual(['ai_model_a']);
  });

  it('refuses a token without an organization (403) and a request without a token (401) before any read', async () => {
    seed('ai_model_1', 'ai-model', { model_id: 'm' });

    const noOrganization = await exportBom(bearer('user-none'));
    const noToken = await exportBom({});

    expect(noOrganization.status).toBe(403);
    expect(noOrganization.body.code).toBe('ORGANIZATION_REQUIRED');
    expect(noToken.status).toBe(401);
    expect(graphReads).toBe(0);
  });

  it.each(['ai-model', 'ai-dataset'])('is 503 with no component while an %s CI has an unsettled operation', async type => {
    seed('ai_settled', 'ai-model', { model_id: 'm' });
    seed('ai_unsettled', type, { model_id: 'n' });
    unsettled.push({ organizationId: ORG_A, ciId: 'ai_unsettled' });

    const res = await exportBom();

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ success: false, error: 'Service Unavailable', message: 'CI list temporarily unavailable' });
  });

  it("is not held up by an unsettled CI that is not exported, or by another organization's", async () => {
    seed('ai_model_a', 'ai-model', { model_id: 'm' });
    seed('ci_server', 'server');
    seed('ai_model_b', 'ai-model', { model_id: 'n' }, ORG_B);
    unsettled.push({ organizationId: ORG_A, ciId: 'ci_server' }, { organizationId: ORG_B, ciId: 'ai_model_b' });

    expect((await exportBom()).status).toBe(200);
  });

  it('exports 10000 components and is 422 with none for 10001', async () => {
    for (let i = 0; i < 10_000; i++) seed(`ai_model_${i}`, 'ai-model', { model_id: `m${i}` });

    const full = await exportBom();
    seed('ai_dataset_1', 'ai-dataset');
    const over = await exportBom();

    expect(full.status).toBe(200);
    expect(full.body.components).toHaveLength(10_000);
    expect(over.status).toBe(422);
    expect(over.body).toEqual({
      success: false,
      error: 'Unprocessable Entity',
      message: 'The organization has more than 10000 AI models and datasets; a partial ML-BOM is not exported',
    });
  }, 30_000);

  it("runs at most two of one organization's exports at a time", async () => {
    let release!: () => void;
    holdGraph = new Promise<void>(resolve => { release = resolve; });
    const responses = [exportBom(), exportBom(), exportBom()].map(pending => pending.then(res => res.status));
    while (arrivals < 3 || graphReads < 2) await new Promise(resolve => setTimeout(resolve, 5));
    await new Promise(resolve => setTimeout(resolve, 200));

    expect(graphReads).toBe(2);
    release();
    expect(await Promise.all(responses)).toEqual([200, 200, 200]);
  });

  it('is checked by a validator that rejects a wrong component type', async () => {
    seed('ai_model_1', 'ai-model', FULL_MODEL);
    const bom = (await exportBom()).body;
    expect(violations(bom)).toEqual([]);

    bom.components[0].type = 'ml-model';

    expect(violations(bom)).not.toEqual([]);
  });
});
