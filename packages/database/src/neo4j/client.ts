// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// packages/database/src/neo4j/client.ts

import neo4j, { AuthToken, Config, Driver, Session, SessionMode, Node, Relationship, Path, PathSegment } from 'neo4j-driver';
import { randomUUID } from 'crypto';
import {
  logger, CI, CIInput, ciIncarnationId, CIAnalyticsLimitError, MAX_CI_ANALYTICS_NODES, sanitizeCITypeForLabel, validateRelationshipType,
  isSourceOwnedCIType, SourceOwnedError, parseStoredMetadata,
} from '@cmdb/common';
import * as fs from 'fs';
import * as path from 'path';
import { getPostgresClient } from '../postgres/client';
import { assertPlanRepresentable, boundOversizedSnapshot, enc, isStorableString, PlanUnrepresentableError } from '../journal/encoding';
import type { Encoded } from '../journal/encoding';
import {
  assertJournalSchema, JournalConflictError, JournalGapError, JournalGraphRunner, JournalPlanThrottledError, JournalTargetMissingError,
  ReconciliationJournal, StoredPlan, JournalUnavailableError, assertExternalIdSchema, type JournalActorType,
  type RelationshipEvidence,
} from '../journal/journal';
import { auditChainReady } from '../postgres/audit.service';
import { SOURCE_OWNED_WRITE, type SourceOwnedGrant } from './source-owned-grant';

/** HAP-1442: a write without the sync writer's grant may not give a CI an AI class (`type`/`ci_type`, any spelling). */
function refuseSourceOwnedType(props: Record<string, unknown>, grant: SourceOwnedGrant | undefined): void {
  if (grant === SOURCE_OWNED_WRITE) return;
  if (Object.entries(props).some(([key, value]) => ['type', 'ci_type'].includes(key.replace(/^_+/, '').toLowerCase())
    && isSourceOwnedCIType(value))) throw new SourceOwnedError();
}

const EVIDENCE_TOKEN = /^[a-z][a-z0-9_]*$/;
/**
 * HAP-2029: the receipt descriptor of a relationship write, validated in process before anything is reserved (a bad one is
 * a programmer error, not a request error). Default: `declared` by `api`. Mirrors the table's CHECKs so T2 cannot fail on it.
 */
function relationshipEvidenceDescriptor(evidence: RelationshipEvidence = { evidenceClass: 'declared', sourceName: 'api', method: 'api' }): {
  evidenceClass: RelationshipEvidence['evidenceClass']; sourceName: string; sourceId: string | null; sourceVersion: string | null;
  method: string; rationaleCode: string | null;
} {
  const text = (value: unknown, max: number, optional: boolean): string | null => {
    if (value === undefined && optional) return null;
    if (typeof value !== 'string' || value.trim() === '' || value.length > max || !isStorableString(value)) {
      throw new Error('Invalid relationship evidence descriptor');
    }
    return value;
  };
  const token = (value: unknown, optional: boolean): string | null => {
    const checked = text(value, 40, optional);
    if (checked !== null && !EVIDENCE_TOKEN.test(checked)) throw new Error('Invalid relationship evidence descriptor');
    return checked;
  };
  if (evidence.evidenceClass !== 'declared' && evidence.evidenceClass !== 'static_observed') {
    throw new Error('Invalid relationship evidence descriptor');
  }
  return { evidenceClass: evidence.evidenceClass, sourceName: text(evidence.sourceName, 100, false)!,
    sourceId: text(evidence.sourceId, 255, true), sourceVersion: text(evidence.sourceVersion, 100, true),
    method: token(evidence.method, false)!, rationaleCode: token(evidence.rationaleCode, true) };
}

/**
 * Explicit opt-out of CI tenant scoping, for callers that have no request
 * organization: system jobs (ETL, reconciliation) and API paths whose tenant
 * scoping has not landed yet. Reads and traversals match CIs of every
 * organization; createCI writes no organization_id, so org-scoped reads never
 * return that CI.
 */
export const UNSCOPED_CI_ACCESS: unique symbol = Symbol('UNSCOPED_CI_ACCESS');

/**
 * Tenant scope of a CI operation: the caller's organization id, or
 * UNSCOPED_CI_ACCESS. With an organization id, reads/updates/deletes only match
 * :CI nodes whose organization_id equals it, traversals never hop through or
 * return a node of another organization, and createCI stamps it.
 */
export type CIOrganizationScope = string | typeof UNSCOPED_CI_ACCESS;

/** The $organizationId parameter for a scope; null only for UNSCOPED_CI_ACCESS. */
function organizationIdParam(scope: CIOrganizationScope): string | null {
  if (scope === UNSCOPED_CI_ACCESS) {
    return null;
  }
  if (typeof scope !== 'string' || scope.length === 0) {
    throw new Error('CI organization scope must be an organization id or UNSCOPED_CI_ACCESS');
  }
  return scope;
}

/** WHERE clause restricting `ci` to the scope's organization ('' when unscoped). */
function nodeScopeClause(organizationId: string | null): string {
  return organizationId === null ? '' : 'WHERE ci.organization_id = $organizationId';
}

/** HAP-784 audit changes of `fields`, v16 §3.8-encoded like the plan they ride in. */
function auditChanges(fields: string[], previous: Record<string, unknown>, next: Record<string, unknown>): Encoded {
  return enc(fields.map(field => ({ field, old_value: previous[field] ?? null, new_value: next[field] ?? null })));
}
/** HAP-784/HAP-1001 UPDATE audit of the keys of `next` whose stored value differs from `current`. */
function auditUpdate(current: Record<string, unknown>, next: Record<string, unknown>): StoredPlan['audit'] {
  return { action: 'UPDATE', changes: auditChanges(Object.keys(next)
    .filter(key => JSON.stringify(enc(current[key])) !== JSON.stringify(enc(next[key]))), current, next) };
}


export const MAX_CI_TRAVERSAL_NODES = 100;
export const MAX_CI_TRAVERSAL_WORK = 400;
export const CI_TRAVERSAL_QUERY_TIMEOUT_MS = 5000;
/**
 * HAP-2030: an AI-sync re-observation of an unchanged edge appends at most one receipt per edge, source and this many hours.
 * 24 h against the 7-day `static_observed` window: growth is one row per edge per day, and a missed run never flips a state.
 */
export const REOBSERVATION_THROTTLE_HOURS = 24;

export class CITraversalLimitError extends Error {
  constructor() {
    super('CI traversal resource limit exceeded');
  }
}

export interface CITraversalWork {
  remaining: number;
  nodes: Set<string>;
  pending: Promise<void>;
}

export function createCITraversalWork(): CITraversalWork {
  return { remaining: MAX_CI_TRAVERSAL_WORK, nodes: new Set<string>(), pending: Promise.resolve() };
}

/** Serialize sibling traversals, reserving the remaining row allowance before Neo4j runs. */
export async function runWithinCITraversalBudget<T>(
  work: CITraversalWork, run: (rowLimit: number) => Promise<T[]>
): Promise<T[]> {
  const previous = work.pending;
  let release!: () => void;
  work.pending = new Promise<void>(resolve => { release = resolve; });
  try {
    await previous;
    const reserved = work.remaining;
    if (reserved === 0) throw new CITraversalLimitError();
    work.remaining -= reserved;
    const records = await run(reserved + 1);
    if (records.length > reserved) throw new CITraversalLimitError();
    work.remaining += reserved - records.length;
    return records;
  } finally {
    release();
  }
}

type TraversalEdge = {
  source: Node;
  target: Node;
  relationship: Relationship;
  startNodeId: string;
  endNodeId: string;
};

type TraversalNode = { node: Node; distance: number };

/** HAP-2030: a relationship as stored: `from` is its start CI, `to` its end CI, `type` the Neo4j relationship type. */
export interface CIEdgeRef { from: string; to: string; type: string }
const edgeRef = (edge: TraversalEdge): CIEdgeRef => ({ from: edge.startNodeId, to: edge.endNodeId, type: edge.relationship.type });

/** True for the URL schemes that carry encryption and trust themselves; reads the scheme prefix only, never the rest of the URI. */
const uriSchemeSelectsTls = (uri: string): boolean => /^(?:bolt|neo4j)\+s(?:sc)?:/i.test(uri);

/** True for the `+ssc` schemes, which make the driver trust any certificate. Reads the scheme prefix only. */
const uriSchemeTrustsAll = (uri: string): boolean => /^(?:bolt|neo4j)\+ssc:/i.test(uri);

/**
 * Strict TLS toggle: unset or empty is off, exactly `true` is on, exactly `false` is off, anything else throws.
 * A value such as `TRUE` or `1` must never silently leave the connection in plaintext. The error names the variable
 * and never echoes the value.
 */
const readTlsToggle = (name: string): boolean => {
  const value = process.env[name];
  if (value === undefined || value === '') return false;
  if (value !== 'true' && value !== 'false') throw new Error(`${name} must be true or false when set`);
  return value === 'true';
};

const TRUST_STRATEGIES = ['TRUST_SYSTEM_CA_SIGNED_CERTIFICATES', 'TRUST_ALL_CERTIFICATES'] as const;
type TrustStrategy = (typeof TRUST_STRATEGIES)[number];

/**
 * Strict trust strategy: undefined or empty is not set, exactly one of the two accepted names passes, anything else
 * throws (whitespace, case, and `TRUST_CUSTOM_CA_SIGNED_CERTIFICATES`, which this client cannot satisfy because it
 * never passes `trustedCertificates`). The driver would only reject it at the first connection. The error names the
 * setting and never echoes the value.
 */
const readTrustStrategy = (setting: string, value: unknown): TrustStrategy | undefined => {
  if (value === undefined || value === '') return undefined;
  if (!TRUST_STRATEGIES.includes(value as TrustStrategy)) {
    throw new Error(`${setting} must be ${TRUST_STRATEGIES[0]} or ${TRUST_STRATEGIES[1]} when set`);
  }
  return value as TrustStrategy;
};

export class Neo4jClient {
  private driver: Driver;
  private activeCIAnalyticsReads = 0;
  private readonly driverConfig: Config;
  private readonly connection: { uri: string; auth: AuthToken };
  /** v16 §4.2: W and the recovery fence run on a dedicated driver with a 5 s acquisition bound. */
  private journalDriver?: Driver;
  private readonly runJournalStatement: JournalGraphRunner = async (query, params) => {
    this.journalDriver ??= neo4j.driver(this.connection.uri, this.connection.auth,
      { ...this.driverConfig, connectionAcquisitionTimeout: 5_000 });
    const session = this.journalDriver.session({ database: 'neo4j' });
    try {
      // Auto-commit only: never executeWrite (managed retry) and never re-sent.
      return (await session.run(query, params, { timeout: 10_000 })).records.map(record => record.toObject());
    } finally {
      await session.close();
    }
  };
  readonly journal = new ReconciliationJournal(this.runJournalStatement);
  assertJournalReady(merge = false): Promise<void> { return assertJournalSchema(this.runJournalStatement, merge); }

  constructor(uri: string, username: string, password: string, config?: {
    encrypted?: boolean;
    trust?: 'TRUST_ALL_CERTIFICATES' | 'TRUST_SYSTEM_CA_SIGNED_CERTIFICATES';
  }) {
    const schemeSelectsTls = uriSchemeSelectsTls(uri);
    // Every toggle is parsed (no short-circuit) so a malformed one refuses to start whatever the others say.
    const toggles = ['NEO4J_SSL_ENABLED', 'NEO4J_ENCRYPTION', 'NEO4J_ENCRYPTED'].map(readTlsToggle);
    const sslEnabled = toggles.some(Boolean) || config?.encrypted === true;

    // Determine trust strategy
    // Both inputs are parsed (no short-circuit), whatever the URI scheme and TLS toggles say, before any driver exists.
    const configTrust = readTrustStrategy('Neo4j trust', config?.trust);
    const envTrust = readTrustStrategy('NEO4J_SSL_TRUST_STRATEGY', process.env['NEO4J_SSL_TRUST_STRATEGY']);
    const explicitTrust = configTrust || envTrust;
    const trustStrategy: NonNullable<Config['trust']> = explicitTrust || 'TRUST_SYSTEM_CA_SIGNED_CERTIFICATES';

    // A `+ssc` scheme trusts any certificate: an explicit stricter trust strategy is a conflict, not an override.
    const trustsAll = uriSchemeTrustsAll(uri);
    if (trustsAll && explicitTrust && explicitTrust !== 'TRUST_ALL_CERTIFICATES') {
      throw new Error('A +ssc Neo4j URI trusts any certificate and conflicts with an explicit certificate trust strategy');
    }

    // neo4j-driver throws when `encrypted`/`trust` are given next to a scheme that already carries them.
    this.driverConfig = {
      maxConnectionLifetime: 3 * 60 * 60 * 1000, // 3 hours
      maxConnectionPoolSize: 50,
      ...(schemeSelectsTls ? {} : {
        encrypted: sslEnabled ? 'ENCRYPTION_ON' : 'ENCRYPTION_OFF',
        trust: trustStrategy,
      }),
    };
    this.connection = { uri, auth: neo4j.auth.basic(username, password) };
    this.driver = neo4j.driver(uri, this.connection.auth, {
      ...this.driverConfig,
      connectionAcquisitionTimeout: 2 * 60 * 1000, // 2 minutes
    });

    if (trustsAll) {
      logger.warn('Neo4j client initialized with encryption set by the URI scheme; certificate verification is disabled by the +ssc scheme');
    } else if (schemeSelectsTls) {
      logger.info('Neo4j client initialized with encryption set by the URI scheme');
    } else if (sslEnabled && trustStrategy === 'TRUST_ALL_CERTIFICATES') {
      // The constructor option wins over the environment, so name the source that decided.
      logger.warn(configTrust === 'TRUST_ALL_CERTIFICATES'
        ? 'Neo4j client initialized with SSL/TLS encryption enabled; certificate verification is disabled by the Neo4jClient trust option TRUST_ALL_CERTIFICATES'
        : 'Neo4j client initialized with SSL/TLS encryption enabled; certificate verification is disabled by NEO4J_SSL_TRUST_STRATEGY=TRUST_ALL_CERTIFICATES');
    } else if (sslEnabled) {
      logger.info('Neo4j client initialized with SSL/TLS encryption enabled');
    } else {
      logger.warn('Neo4j client initialized WITHOUT encryption (development mode)');
    }
  }

  async verifyConnectivity(): Promise<void> {
    const session = this.driver.session();
    try {
      await session.run('RETURN 1');
      logger.info('Neo4j connection verified');
    } finally {
      await session.close();
    }
  }

  /**
   * Initialize Neo4j database schema by executing the init-neo4j.cypher script
   * Creates constraints, indexes, and full-text search capabilities
   * @param schemaFilePath - Optional custom path to schema file
   */
  async initializeSchema(schemaFilePath?: string): Promise<void> {
    const session = this.driver.session();

    try {
      // Determine the schema file path
      const defaultSchemaPath = path.resolve(
        __dirname,
        '../../../../infrastructure/scripts/init-neo4j.cypher'
      );
      const filePath = schemaFilePath || defaultSchemaPath;

      // Check if file exists
      if (!fs.existsSync(filePath)) {
        throw new Error(`Schema file not found at: ${filePath}`);
      }

      // Read the Cypher script
      const cypherScript = fs.readFileSync(filePath, 'utf-8');

      // Split the script into individual statements
      // Filter out comments and empty lines
      const statements = cypherScript
        .split(';')
        .map(stmt => stmt.trim())
        .filter(stmt => {
          // Remove empty statements and comment-only lines
          const lines = stmt.split('\n').filter(line => {
            const trimmed = line.trim();
            return trimmed && !trimmed.startsWith('//');
          });
          return lines.length > 0;
        });

      logger.info(`Initializing Neo4j schema from: ${filePath}`);
      logger.info(`Executing ${statements.length} statements...`);

      // Execute each statement
      let successCount = 0;
      let skipCount = 0;

      for (const statement of statements) {
        if (!statement) continue;

        try {
          await session.run(statement);
          successCount++;

          // Log progress for major operations
          if (statement.includes('CREATE CONSTRAINT')) {
            const match = statement.match(/FOR \((\w+):(\w+)\)/);
            if (match) {
              logger.info(`Created constraint for :${match[2]}`);
            }
          } else if (statement.includes('CREATE INDEX')) {
            const match = statement.match(/FOR \((\w+):(\w+)\)/);
            if (match) {
              logger.info(`Created index for :${match[2]}`);
            }
          } else if (statement.includes('CREATE FULLTEXT INDEX')) {
            logger.info('Created full-text search index');
          }
        } catch (error: any) {
          // Skip if constraint/index already exists
          if (error.message && error.message.includes('already exists')) {
            skipCount++;
          } else {
            logger.error(`Failed to execute statement: ${statement.substring(0, 100)}...`);
            throw error;
          }
        }
      }

      logger.info(`Schema initialization complete: ${successCount} statements executed, ${skipCount} skipped (already exist)`);

      // Verify schema by showing constraints and indexes
      const constraints = await session.run('SHOW CONSTRAINTS');
      const indexes = await session.run('SHOW INDEXES');

      logger.info(`Total constraints: ${constraints.records.length}`);
      logger.info(`Total indexes: ${indexes.records.length}`);

    } catch (error) {
      logger.error('Failed to initialize Neo4j schema', error);
      throw error;
    } finally {
      await session.close();
    }
  }

  /** `accessMode` is the driver's `defaultAccessMode` (`neo4j.session.READ`); omitted, the driver's default (WRITE). */
  getSession(database = 'neo4j', accessMode?: SessionMode): Session {
    return this.driver.session(accessMode === undefined ? { database } : { database, defaultAccessMode: accessMode });
  }

  async close(): Promise<void> {
    await this.journalDriver?.close();
    await this.driver.close();
  }

  // CI Operations
  /** Raw stored properties of an owned CI (metadata stays its stored string); null when missing or foreign. */
  async getCIProperties(id: string, organizationId: string): Promise<Record<string, unknown> | null> {
    const session = this.getSession();
    try {
      const result = await session.run(
        'MATCH (ci:CI {id: $id}) WHERE ci.organization_id = $organizationId RETURN properties(ci) AS props',
        { id, organizationId }, { timeout: 10_000 });
      return result.records.length ? result.records[0]!.get('props') as Record<string, unknown> : null;
    } finally {
      await session.close();
    }
  }

  /**
   * HAP-1444: one page (key order, after `after`) of this organization's values of `field` on CIs of `type`, e.g. the
   * release digests it holds. `field` is a property name, checked before it reaches the statement.
   */
  async listOwnedKeys(organizationId: string, type: string, field: string, after: string, limit = 500): Promise<string[]> {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(field) || !Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new Error('listOwnedKeys: invalid field or limit');
    }
    const session = this.getSession();
    try {
      const result = await session.run(
        `MATCH (ci:CI) WHERE ci.organization_id = $organizationId AND ci.type = $type AND ci[$field] > $after
         RETURN ci[$field] AS key ORDER BY key LIMIT $rowLimit`,
        { organizationId, type, field, after, rowLimit: neo4j.int(limit) }, { timeout: 10_000 });
      return result.records.map(record => record.get('key') as string);
    } finally {
      await session.close();
    }
  }

  /** HAP-1444: whether this organization's CI `fromId` has a `type` relationship to its CI `toId`. */
  async relationshipExists(organizationId: string, fromId: string, type: string, toId: string): Promise<boolean> {
    const label = validateRelationshipType(type);
    const session = this.getSession();
    try {
      const result = await session.run(
        `OPTIONAL MATCH (a:CI {id: $from})-[r:${label}]->(b:CI {id: $to})
         WHERE a.organization_id = $organizationId AND b.organization_id = $organizationId
         RETURN count(r) > 0 AS present`,
        { from: fromId, to: toId, organizationId }, { timeout: 10_000 });
      return result.records[0]?.get('present') === true;
    } finally {
      await session.close();
    }
  }

  /**
   * v16 §5.2 steps 5–6: schema gate, then the owned lookup. A missing or
   * foreign CI is `false` (the caller's identical 404); the caller's own
   * pending/failed operation on the id is the gap 409.
   * HAP-1442: an owned AI CI (source-owned class) is SourceOwnedError unless the caller holds the sync writer's grant;
   * this runs before T1, so every refused update, delete, restore, merge, resolve or relationship write writes nothing.
   */
  private async admitOwned(organizationId: string, ids: string[], grant?: SourceOwnedGrant): Promise<boolean> {
    // HAP-1001 D12: every owned write commits audit rows in T2, so without the chain key it is 503 before T1 (owned,
    // foreign and missing ids alike).
    if (!auditChainReady()) throw new JournalUnavailableError();
    await assertJournalSchema(this.runJournalStatement);
    for (const id of ids) {
      const owned = await this.getCI(id, organizationId, 10_000);
      if (owned) {
        if (grant !== SOURCE_OWNED_WRITE && isSourceOwnedCIType(owned._type)) throw new SourceOwnedError();
        continue;
      }
      const gap = await getPostgresClient().query(`SELECT 1 FROM ci_reconciliation_operations
        WHERE organization_id = $1 AND ci_id = $2 AND state IN ('pending', 'failed') LIMIT 1`, [organizationId, id]);
      if (gap.rows.length) throw new JournalGapError();
      return false;
    }
    return true;
  }

  // CI operations. Every :CI mutation below is one journaled, fenced operation (v16 §3, §4).
  /**
   * Direct create; the caller's server-issued `id` (REST, GraphQL: T5) is the immutable identity and journal key.
   * A client `external_id` (REST create, FD17-S3) is unique per organization: 503 before any journal row until the
   * schema enforces exactly that; a same-org duplicate is the constraint abort (409, no value echoed).
   */
  async createCI(ci: CIInput, organizationId: string, actor: string,
    sourceOwned?: { grant: SourceOwnedGrant; properties: Record<string, unknown> },
    actorType: JournalActorType = 'user', auditMetadata?: Record<string, unknown>): Promise<CI> {
    const id = (ci as { id?: string }).id || ci._id || randomUUID();
    const type = (ci as { type?: string }).type || ci._type;
    // HAP-1442: AI classes are created only by AISyncWriter, which holds the grant; refused before any journal row.
    if (isSourceOwnedCIType(type) && sourceOwned?.grant !== SOURCE_OWNED_WRITE) throw new SourceOwnedError();
    await assertJournalSchema(this.runJournalStatement);
    if (ci.external_id !== undefined && ci.external_id !== null) await assertExternalIdSchema(this.runJournalStatement);
    const label = sanitizeCITypeForLabel(type);
    const props = {
      ...sourceOwned?.properties,
      external_id: ci.external_id ?? null, name: ci.name, type, status: ci.status || 'active',
      environment: ci.environment || 'development',
      discovered_at: neo4j.types.DateTime.fromStandardDate(new Date(ci.discovered_at || Date.now())),
      discovery_provider: (ci as { discovery_provider?: string }).discovery_provider || null,
      metadata: JSON.stringify(ci.metadata || {}), incarnation_id: randomUUID(),
    };
    return this.journal.run({
      organizationId, actor, actorType, auditMetadata, operation: 'direct_write', ciIds: [id],
      plan: async () => ({ graph: { kind: 'create', label, params: enc({ id, props }) },
        audit: { action: 'CREATE', changes: auditChanges(Object.keys(props), {}, props) } }),
      result: async () => (await this.getCI(id, organizationId))!,
    });
  }

  /**
   * Journaled direct property update of an owned CI (state only, A-10); values are
   * stored as given (callers validate them as Neo4j-storable). Null when missing or foreign.
   * Identity, tenant, fence aliases, the incarnation and external_id (D17-3: REST create only) never change in place.
   * Every call (updateCI, ITIL, GraphQL) adds the T2 audit row of the changed keys (HAP-784, HAP-1001).
   * `guard` (HAP-3637) sees the stored properties inside the plan, under the journal slot, and may throw to refuse the
   * write: nothing is written and the error reaches the caller.
   */
  async updateCIProperties(id: string, props: Record<string, unknown>, organizationId: string,
    actor: string, grant?: SourceOwnedGrant, actorType: JournalActorType = 'user',
    guard?: (current: Record<string, unknown>) => void): Promise<Record<string, unknown> | null> {
    if (Object.keys(props).some(key => ['id', 'organization_id', 'organizationid', 'op_id', 'reconciliation_op_id',
      'created_at', 'incarnation_id', 'external_id'].includes(key.replace(/^_+/, '').toLowerCase()))) {
      throw new Error('CI identity and incarnation cannot be updated');
    }
    refuseSourceOwnedType(props, grant);
    return this.reconcileOwned(id, organizationId, actor, 'direct_write', async current => {
      guard?.(current);
      // A pre-incarnation node gets its marker in the same W.
      const write = typeof current['incarnation_id'] === 'string' ? props : { ...props, incarnation_id: randomUUID() };
      return { graph: { kind: 'update', label: null, params: enc({ id, props: write }) }, audit: auditUpdate(current, props) };
    }, () => this.getCIProperties(id, organizationId), grant, actorType);
  }

  /**
   * One journaled operation on an owned CI whose plan reads the current stored
   * properties under the slot: direct updates, restore, and the reconciliation merge,
   * hold and conflict resolve (v16 §3.1, §7). Null when missing or foreign.
   * An AI CI is SourceOwnedError before T1 unless `grant` is the sync writer's (HAP-1442).
   * `actorType` is the audit row's (HAP-1608): `system` only for a writer acting on its own behalf.
   */
  async reconcileOwned<T>(id: string, organizationId: string, actor: string,
    operation: 'direct_write' | 'update' | 'resolve_conflict' | 'restore',
    plan: (current: Record<string, unknown>) => Promise<StoredPlan>, result: (groupId: string) => Promise<T>,
    grant?: SourceOwnedGrant, actorType: JournalActorType = 'user'): Promise<T | null> {
    if (!(await this.admitOwned(organizationId, [id], grant))) return null;
    try {
      return await this.journal.run({
        organizationId, actor, actorType, operation, ciIds: [id], result,
        plan: async () => {
          const current = await this.getCIProperties(id, organizationId);
          if (!current) throw new JournalTargetMissingError();
          return plan(current);
        },
      });
    } catch (error) {
      if (error instanceof JournalTargetMissingError) return null;
      throw error;
    }
  }

  async updateCI(id: string, updates: Partial<CIInput>, organizationId: string, actor: string): Promise<CI | null> {
    const props: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(updates)) {
      if (value === undefined || value === null) continue;
      props[key] = key === 'metadata' ? JSON.stringify(value) : value;
    }
    return await this.updateCIProperties(id, props, organizationId, actor) ? this.getCI(id, organizationId) : null;
  }

  /**
   * Journaled restore (v16 §4.1): `props` and the timestamps come from an
   * owned baseline; the caller has dropped reserved keys. Null when missing or foreign.
   * HAP-1001: audited as an UPDATE of the changed keys (W keeps a stored timestamp when the baseline's is null).
   */
  async restoreCI(id: string, props: Record<string, unknown>, createdAt: unknown, discoveredAt: unknown,
    organizationId: string, actor: string): Promise<Record<string, unknown> | null> {
    refuseSourceOwnedType(props, undefined);
    return this.reconcileOwned(id, organizationId, actor, 'restore', async current => ({
      graph: { kind: 'restore', label: null, params: enc({ id, props, createdAt, discoveredAt }) },
      audit: auditUpdate(current, { ...props, ...Object.fromEntries(Object.entries({ created_at: createdAt,
        discovered_at: discoveredAt }).filter(([, value]) => value !== null && value !== undefined)) }),
    }), () => this.getCIProperties(id, organizationId));
  }

  /**
   * Bound concurrent request-scoped CI analytics reads process-wide. The slot
   * covers only the Neo4j round trip; callers never hold it while they consume a result.
   */
  private async withCIAnalyticsRead<T>(read: () => Promise<T>): Promise<T> {
    if (this.activeCIAnalyticsReads >= 8) throw new CIAnalyticsLimitError();
    this.activeCIAnalyticsReads++;
    try {
      return await read();
    } finally {
      this.activeCIAnalyticsReads--;
    }
  }

  /** Enumerate at most one bounded page; never serialize an entire tenant graph into SQL. */
  async listCIIncarnations(scope: CIOrganizationScope): Promise<Array<{
    ciId: string; incarnationId: string; organizationId: string; ciType: string | null
  }>> {
    const organizationId = organizationIdParam(scope);
    return this.withCIAnalyticsRead(async () => {
      const session = this.getSession();
      try {
        const result = await session.run(
          `MATCH (ci:CI) WHERE ${organizationId === null ? 'ci.organization_id IS NOT NULL' : 'ci.organization_id = $organizationId'}
           RETURN ci.id AS ciId, ci.incarnation_id AS incarnationId, ci.organization_id AS ownerId,
                  coalesce(ci.type, ci.ci_type) AS ciType
           LIMIT $rowLimit`,
          { organizationId, rowLimit: neo4j.int(MAX_CI_ANALYTICS_NODES + 1) },
          { timeout: 5000 }
        );
        if (result.records.length > MAX_CI_ANALYTICS_NODES) throw new CIAnalyticsLimitError();
        const incarnations: Array<{ ciId: string; incarnationId: string; organizationId: string; ciType: string | null }> = [];
        for (const record of result.records) {
          const incarnationId = ciIncarnationId(record.get('incarnationId') as string | null);
          const ownerId = record.get('ownerId');
          if (incarnationId && typeof ownerId === 'string') {
            incarnations.push({ ciId: record.get('ciId') as string, incarnationId,
              organizationId: ownerId, ciType: record.get('ciType') as string | null });
          }
        }
        return incarnations;
      } finally {
        await session.close();
      }
    });
  }

  /**
   * Tenant-only keyset pages for anomaly aggregates. Never return a partial
   * aggregate after the work budget is exhausted, even if some rows are NULL.
   * Single-CI mutations use getCI instead and are independent of tenant size.
   * HAP-613: each page acquires and releases its own analytics read slot before
   * yielding, so a slow or abandoned consumer never holds one.
   */
  async *iterateScopedAnomalyIncarnationPages(scope: CIOrganizationScope): AsyncGenerator<Array<{
    ciId: string; incarnationId: string
  }>> {
    const organizationId = organizationIdParam(scope);
    if (!organizationId) throw new CIAnalyticsLimitError();
    let afterId = '';
    for (let page = 0; page < 8; page++) {
      const records = await this.withCIAnalyticsRead(async () => {
        const session = this.getSession();
        try {
          return (await session.run(
            `MATCH (ci:CI)
             WHERE ci.organization_id = $organizationId AND ci.id > $afterId
             RETURN ci.id AS ciId, ci.incarnation_id AS incarnationId
             ORDER BY ci.id LIMIT $rowLimit`,
            { organizationId, afterId, rowLimit: neo4j.int(MAX_CI_ANALYTICS_NODES + 1) },
            { timeout: 5000 }
          )).records;
        } finally {
          await session.close();
        }
      });
      const count = Math.min(records.length, MAX_CI_ANALYTICS_NODES);
      if (count === 0) return;
      const incarnations: Array<{ ciId: string; incarnationId: string }> = [];
      for (let i = 0; i < count; i++) {
        const record = records[i]!;
        const incarnationId = ciIncarnationId(record.get('incarnationId') as string | null);
        if (incarnationId) incarnations.push({ ciId: record.get('ciId') as string, incarnationId });
      }
      afterId = records[count - 1]!.get('ciId') as string;
      if (incarnations.length > 0) yield incarnations;
      if (records.length <= MAX_CI_ANALYTICS_NODES) return;
    }
    throw new CIAnalyticsLimitError();
  }

  /**
   * System anomaly scans consume every organization in bounded keyset pages.
   * This does not share request analytics admission: tenant traffic cannot
   * suppress a scheduled scan by filling the request concurrency slots.
   */
  async *iterateUnscopedCIIncarnationPages(): AsyncGenerator<Array<{
    ciId: string; incarnationId: string; organizationId: string; ciType: string | null
  }>> {
    let afterId = '';
    while (true) {
      const session = this.getSession();
      let records: Array<{ get(key: string): unknown }>;
      try {
        const result = await session.run(
          `MATCH (ci:CI)
           WHERE ci.id > $afterId AND ci.organization_id IS NOT NULL
           RETURN ci.id AS ciId, ci.incarnation_id AS incarnationId, ci.organization_id AS ownerId,
                  coalesce(ci.type, ci.ci_type) AS ciType
           ORDER BY ci.id
           LIMIT $rowLimit`,
          { afterId, rowLimit: neo4j.int(MAX_CI_ANALYTICS_NODES) },
          { timeout: 5000 }
        );
        records = result.records;
      } finally {
        await session.close();
      }
      if (records.length === 0) return;
      afterId = records[records.length - 1]!.get('ciId') as string;
      const incarnations: Array<{ ciId: string; incarnationId: string; organizationId: string; ciType: string | null }> = [];
      for (const record of records) {
        const incarnationId = ciIncarnationId(record.get('incarnationId') as string | null);
        const ownerId = record.get('ownerId');
        if (incarnationId && typeof ownerId === 'string') {
          incarnations.push({ ciId: record.get('ciId') as string, incarnationId,
            organizationId: ownerId, ciType: record.get('ciType') as string | null });
        }
      }
      if (incarnations.length > 0) yield incarnations;
      if (records.length < MAX_CI_ANALYTICS_NODES) return;
    }
  }

  async getCI(id: string, scope: CIOrganizationScope, timeoutMs?: number): Promise<CI | null> {
    const organizationId = organizationIdParam(scope);
    const session = this.getSession();
    try {
      const result = await session.run(
        `MATCH (ci:CI {id: $id}) ${nodeScopeClause(organizationId)} RETURN ci`,
        { id, organizationId },
        timeoutMs === undefined ? undefined : { timeout: timeoutMs }
      );

      if (result.records.length === 0) {
        return null;
      }

      return this.recordToCI(result.records[0]!.get('ci'));
    } finally {
      await session.close();
    }
  }

  /**
   * Existing graph CIs predate incarnation IDs. Assign on the first owned
   * derived write, atomically in Neo4j; racing writers receive the same ID.
   * An absent/foreign CI returns null without exposing which case occurred.
   */
  async ensureCIIncarnation(id: string, scope: CIOrganizationScope, timeoutMs?: number): Promise<string | null> {
    const organizationId = organizationIdParam(scope);
    const session = this.getSession();
    try {
      const result = await session.run(
        `MATCH (ci:CI {id: $id})
         ${nodeScopeClause(organizationId)}
         SET ci.incarnation_id = coalesce(ci.incarnation_id, randomUUID())
         RETURN ci.incarnation_id AS incarnationId`,
        { id, organizationId },
        timeoutMs === undefined ? undefined : { timeout: timeoutMs }
      );
      return result.records.length ? result.records[0]!.get('incarnationId') as string : null;
    } finally {
      await session.close();
    }
  }

  /**
   * HAP-2030: the CURRENT incarnation of each owned CI in one statement; a read, so it assigns nothing. An id the scope does
   * not own or that no longer exists is absent from the map; an owned legacy CI with no incarnation maps to null.
   */
  async getCIIncarnations(ids: string[], scope: CIOrganizationScope, timeoutMs: number): Promise<Map<string, string | null>> {
    const organizationId = organizationIdParam(scope);
    const incarnations = new Map<string, string | null>();
    if (ids.length === 0) return incarnations;
    const session = this.getSession();
    try {
      const result = await session.run(
        `MATCH (ci:CI) WHERE ${organizationId === null ? 'ci.organization_id IS NOT NULL' : 'ci.organization_id = $organizationId'}
           AND ci.id IN $ids
         RETURN ci.id AS ciId, ci.incarnation_id AS incarnationId`,
        { organizationId, ids }, { timeout: timeoutMs });
      for (const record of result.records) {
        incarnations.set(record.get('ciId') as string, ciIncarnationId(record.get('incarnationId') as string | null));
      }
      return incarnations;
    } finally {
      await session.close();
    }
  }

  /**
   * Journaled delete (v16 §6.4). The snapshot is the raw property map read by
   * one statement under the slot; T2 writes exactly one org-stamped `deleted`
   * history row and purges this incarnation's derived drift/impact rows. Prior
   * history is evidence and is never purged. False when missing or foreign.
   */
  async deleteCI(id: string, organizationId: string, actor: string): Promise<boolean> {
    if (!(await this.admitOwned(organizationId, [id]))) return false;
    try {
      return await this.journal.run({
        organizationId, actor, operation: 'delete', ciIds: [id],
        plan: async (): Promise<StoredPlan> => {
          const props = await this.getCIProperties(id, organizationId);
          if (!props) throw new JournalTargetMissingError();
          return this.deletePlan(id, props, enc(props), { action: 'DELETE' });
        },
        result: async () => true,
      });
    } catch (error) {
      if (error instanceof JournalTargetMissingError) return false;
      throw error;
    }
  }

  /** The journaled delete plan; `deleteCI` and the HAP-797 recovery differ only in the history snapshot and the audit metadata. */
  private deletePlan(id: string, props: Record<string, unknown>, previous: Encoded, audit: NonNullable<StoredPlan['audit']>): StoredPlan {
    return {
      graph: { kind: 'delete', label: null, params: enc({ id }) },
      history: { changeType: 'deleted', changedFields: ['*'], source: 'api', previous, next: null,
        incarnationId: ciIncarnationId(props['incarnation_id'] as string | null) },
      audit,
    };
  }

  /** Whether `deleteCI` would pass the journal's plan limits for this CI. `run` stamps `actorType` on the audit entry before that check, so it is set here too. */
  private ordinaryDeleteIsPlannable(id: string, props: Record<string, unknown>): boolean {
    try {
      assertPlanRepresentable(this.deletePlan(id, props, enc(props), { action: 'DELETE', actorType: 'user' }) as unknown as Encoded);
      return true;
    } catch (error) {
      if (error instanceof PlanUnrepresentableError) return false;
      throw error;
    }
  }

  /**
   * HAP-797: the recovery delete of a legacy CI the ordinary `deleteCI` can never remove, because a stored value breaks a
   * §3.6 plan limit (a 422 on every attempt). Same journaled delete, but the history row and the audit `changes` hold a bounded
   * snapshot: each such value is replaced by its byte size and SHA-256 (`boundOversizedSnapshot`), never copied, and the audit
   * metadata names `evidenceRef`, the caller's reference to wherever the full value was preserved. Authorization is the
   * caller's (the route requires the admin role). A CI the ordinary delete can plan (whole plan within the §3.6 limits, up to
   * about 1 MiB) is a 409 (`not_oversized`): that is what `deleteCI` is for. False when missing or foreign.
   */
  async deleteOversizedCI(id: string, organizationId: string, actor: string, evidenceRef: string): Promise<boolean> {
    if (!(await this.admitOwned(organizationId, [id]))) return false;
    try {
      return await this.journal.run({
        organizationId, actor, operation: 'delete', ciIds: [id],
        plan: async (): Promise<StoredPlan> => {
          const props = await this.getCIProperties(id, organizationId);
          if (!props) throw new JournalTargetMissingError();
          // The ordinary delete's own plan decides: if it is representable, deleteCI works and this path must not replace it.
          if (this.ordinaryDeleteIsPlannable(id, props)) throw new JournalConflictError('not_oversized');
          const { snapshot, oversized } = boundOversizedSnapshot(props);
          if (oversized.length === 0) throw new JournalConflictError('not_oversized');
          return this.deletePlan(id, props, snapshot, { action: 'DELETE', metadata: { recovery: 'oversized_delete', evidence_ref: evidenceRef,
            oversized_count: oversized.length, oversized: [...oversized].sort((a, b) => b.bytes - a.bytes).slice(0, 20) } });
        },
        result: async () => true,
      });
    } catch (error) {
      if (error instanceof JournalTargetMissingError) return false;
      throw error;
    }
  }

  /**
   * Journaled two-key relationship write (both endpoints reserved in one T1,
   * one W with two fences). False (nothing written) when either endpoint is
   * missing or foreign, or, on delete, when no such relationship exists.
   * HAP-1001: T2 appends one RELATIONSHIP_ADD/RELATIONSHIP_REMOVE audit row per endpoint.
   * HAP-1444: an endpoint of a source-owned AI class needs the sync writer's grant (AISyncWriter.link).
   * HAP-2029: T2 also appends one evidence receipt (a create `supports`, a delete `contradicts`) bound to both endpoints'
   * current CI incarnations. `evidence` is the trusted in-process descriptor of the asserting writer, default
   * `declared`/`api`; it is never derived from `props` or a request, and an invalid one is a programmer error thrown before
   * anything is reserved.
   */
  async writeRelationship(kind: 'relationship_create' | 'relationship_delete', fromId: string, toId: string,
    type: string, organizationId: string, actor: string, props: Record<string, unknown> = {},
    grant?: SourceOwnedGrant, actorType: JournalActorType = 'user', auditMetadata?: Record<string, unknown>,
    evidence?: RelationshipEvidence): Promise<boolean> {
    const admitted = await this.admitRelationshipWrite(type, evidence, organizationId, [fromId, toId], grant);
    if (!admitted) return false;
    const { label, descriptor } = admitted;
    const create = kind === 'relationship_create';
    const relationship = { type: label, from_id: fromId, to_id: toId, ...(create ? { properties: props } : {}) };
    try {
      return await this.journal.run({
        organizationId, actor, actorType, auditMetadata, operation: 'relationship_write', ciIds: [fromId, toId],
        plan: async () => {
          // Under the slot, so neither endpoint can be deleted or re-created between this read and W.
          const fromIncarnationId = await this.endpointIncarnation(fromId, organizationId);
          const toIncarnationId = await this.endpointIncarnation(toId, organizationId);
          return { graph: { kind, label, params: enc({ from: fromId, to: toId, props }) },
            audit: { action: create ? 'RELATIONSHIP_ADD' : 'RELATIONSHIP_REMOVE', changes: enc([{ field: 'relationship',
              old_value: create ? null : relationship, new_value: create ? relationship : null }]) },
            receipt: { from: fromId, to: toId, fromIncarnationId, toIncarnationId, type: label, ...descriptor,
              polarity: create ? 'supports' : 'contradicts' } };
        },
        result: async () => true,
      });
    } catch (error) {
      if (error instanceof JournalTargetMissingError) return false;
      throw error;
    }
  }

  /** The endpoint's CI incarnation (assigned on first derived write for a legacy CI); a missing or foreign CI is a 404. */
  private async endpointIncarnation(id: string, organizationId: string): Promise<string> {
    const props = await this.getCIProperties(id, organizationId);
    // A malformed stored id is returned untouched by ensureCIIncarnation: validate the fallback too (HAP-2126).
    const incarnationId = (props && ciIncarnationId(props)) ?? ciIncarnationId(await this.ensureCIIncarnation(id, organizationId));
    if (!incarnationId) throw new JournalTargetMissingError();
    return incarnationId;
  }

  /**
   * HAP-2030: whether the edge already has a `supports` receipt of this descriptor's class, source name and source id bound
   * to exactly these endpoint incarnations, in this organization, newer than the throttle period. The period is measured on
   * the database clock (T2 stamps `observed_at` with it), never the process clock.
   */
  async hasRecentObservation(organizationId: string, fromId: string, toId: string, type: string, fromIncarnationId: string,
    toIncarnationId: string, evidence: RelationshipEvidence): Promise<boolean> {
    const label = validateRelationshipType(type);
    const descriptor = relationshipEvidenceDescriptor(evidence);
    const result = await getPostgresClient().query(
      `SELECT EXISTS (SELECT 1 FROM relationship_evidence_receipts
        WHERE organization_id = $1 AND from_ci_id = $2 AND to_ci_id = $3 AND relationship_type = $4
          AND from_incarnation_id = $5::uuid AND to_incarnation_id = $6::uuid
          AND evidence_class = $7 AND polarity = 'supports' AND source_name = $8 AND source_id IS NOT DISTINCT FROM $9
          AND observed_at > now() - make_interval(hours => $10::int)) AS recent`,
      [organizationId, fromId, toId, label, fromIncarnationId, toIncarnationId, descriptor.evidenceClass,
        descriptor.sourceName, descriptor.sourceId, REOBSERVATION_THROTTLE_HOURS]);
    return result.rows[0]?.recent === true;
  }

  /**
   * HAP-2030: re-observation of an UNCHANGED relationship by its source: appends one `supports` receipt (rationale
   * `reobserved`, observer type `system`) through the same journaled path as `writeRelationship`, and nothing else (no W, no
   * fence, no audit row, no property). `throttled` when the edge already has a recent receipt of this exact source (decided
   * again under the slot, so concurrent writers add one row per period); `missing` when an endpoint or the edge is gone.
   */
  async reobserveRelationship(fromId: string, toId: string, type: string, organizationId: string, actor: string,
    grant: SourceOwnedGrant | undefined, evidence: RelationshipEvidence): Promise<'reobserved' | 'throttled' | 'missing'> {
    const admitted = await this.admitRelationshipWrite(type, { ...evidence, rationaleCode: 'reobserved' }, organizationId,
      [fromId, toId], grant);
    if (!admitted) return 'missing';
    const { label, descriptor } = admitted;
    try {
      return await this.journal.run<'reobserved' | 'throttled' | 'missing'>({
        organizationId, actor, actorType: 'system', operation: 'relationship_write', ciIds: [fromId, toId],
        plan: async () => {
          if (!(await this.relationshipExists(organizationId, fromId, label, toId))) throw new JournalTargetMissingError();
          const fromIncarnationId = await this.endpointIncarnation(fromId, organizationId);
          const toIncarnationId = await this.endpointIncarnation(toId, organizationId);
          if (await this.hasRecentObservation(organizationId, fromId, toId, label, fromIncarnationId, toIncarnationId,
            { ...evidence, rationaleCode: 'reobserved' })) throw new JournalPlanThrottledError();
          return { graph: null, receipt: { from: fromId, to: toId, fromIncarnationId, toIncarnationId, type: label,
            ...descriptor, polarity: 'supports' } };
        },
        result: async () => 'reobserved',
      });
    } catch (error) {
      if (error instanceof JournalPlanThrottledError) return 'throttled';
      if (error instanceof JournalTargetMissingError) return 'missing';
      throw error;
    }
  }

  /** The shared prelude of every relationship receipt write: validated type and descriptor, then the owned-endpoint gate. */
  private async admitRelationshipWrite(type: string, evidence: RelationshipEvidence | undefined, organizationId: string,
    ids: string[], grant: SourceOwnedGrant | undefined) {
    const label = validateRelationshipType(type);
    const descriptor = relationshipEvidenceDescriptor(evidence);
    return (await this.admitOwned(organizationId, ids, grant)) ? { label, descriptor } : null;
  }

  /**
   * Expand owned CI nodes once per hop from every root at once. Each
   * statement caps adjacency rows before transfer; the shared budget also
   * charges parallel relationships. A node's distance is from its nearest root.
   * With `refuseBeyondDepth`, depth is a refusing bound like the others: when
   * the last hop's frontier still has an owned edge (to a new node or back
   * into the result), one budgeted probe finds it and the traversal throws
   * CITraversalLimitError instead of returning a graph cut at `depth`.
   */
  private async traverseCIs(
    roots: string[], scope: CIOrganizationScope, depth: number,
    direction: 'in' | 'out', dependencyOnly: boolean, work: CITraversalWork, refuseBeyondDepth = false
  ): Promise<{ nodes: TraversalNode[]; edges: TraversalEdge[]; paths: Path[] }> {
    const organizationId = organizationIdParam(scope);
    if (!Number.isInteger(depth) || depth < 1 || depth > 10) throw new CITraversalLimitError();
    for (const root of roots) work.nodes.add(root);
    if (work.nodes.size > MAX_CI_TRAVERSAL_NODES) throw new CITraversalLimitError();
    const session = this.getSession();
    const nodes: TraversalNode[] = [];
    const edges: TraversalEdge[] = [];
    const rootIds = new Set<string>(roots);
    const discovered = new Set<string>(roots);
    const nodeById = new Map<string, Node>();
    const parents = new Map<string, { sourceId: string; relationship: Relationship }>();
    let frontier = [...rootIds];
    const relation = dependencyOnly ? ':DEPENDS_ON' : '';
    const pattern = direction === 'out'
      ? `(source)-[relationship${relation}]->(target:CI)`
      : `(source)<-[relationship${relation}]-(target:CI)`;
    const hop = (rowLimit: number) => session.run(
      `UNWIND $frontier AS sourceId
       MATCH (source:CI {id: sourceId})
       ${organizationId === null ? '' : 'WHERE source.organization_id = $organizationId'}
       MATCH ${pattern}
       ${organizationId === null ? '' : 'WHERE target.organization_id = $organizationId'}
       RETURN DISTINCT source, target, relationship,
              startNode(relationship).id AS startNodeId,
              endNode(relationship).id AS endNodeId
       LIMIT $rowLimit`,
      { frontier, organizationId, rowLimit: neo4j.int(rowLimit) },
      { timeout: CI_TRAVERSAL_QUERY_TIMEOUT_MS }
    ).then(result => result.records);
    try {
      for (let distance = 1; distance <= depth && frontier.length > 0; distance++) {
        const records = await runWithinCITraversalBudget(work, hop);
        const next: string[] = [];
        for (const record of records) {
          const source = record.get('source') as Node;
          const target = record.get('target') as Node;
          const relationship = record.get('relationship') as Relationship;
          const sourceId = source.properties['id'] as string;
          const targetId = target.properties['id'] as string;
          nodeById.set(sourceId, source);
          edges.push({
            source, target, relationship,
            startNodeId: record.get('startNodeId'),
            endNodeId: record.get('endNodeId'),
          });
          if (discovered.has(targetId)) continue;
          discovered.add(targetId);
          work.nodes.add(targetId);
          if (work.nodes.size > MAX_CI_TRAVERSAL_NODES) throw new CITraversalLimitError();
          nodeById.set(targetId, target);
          parents.set(targetId, { sourceId, relationship });
          nodes.push({ node: target, distance });
          next.push(targetId);
        }
        frontier = next;
      }
      if (refuseBeyondDepth && frontier.length > 0
        && (await runWithinCITraversalBudget(work, () => hop(1))).length > 0) {
        throw new CITraversalLimitError();
      }
      const paths: Path[] = [];
      for (const { node } of nodes) {
        const segments: PathSegment[] = [];
        let at = node.properties['id'] as string;
        while (!rootIds.has(at)) {
          const parent = parents.get(at)!;
          segments.push(new neo4j.types.PathSegment(
            nodeById.get(parent.sourceId)!, parent.relationship, nodeById.get(at)!
          ));
          at = parent.sourceId;
        }
        segments.reverse();
        paths.push(new neo4j.types.Path(nodeById.get(at)!, node, segments));
      }
      return { nodes, edges, paths };
    } finally {
      await session.close();
    }
  }

  async getRelationships(
    ciId: string, scope: CIOrganizationScope,
    direction: 'in' | 'out' | 'both' = 'both', depth: number = 1,
    work: CITraversalWork = createCITraversalWork()
  ) {
    const seen = new Set<string>();
    const relationships: Array<{
      _type: string; _ci: CI; _startCI: CI; _endCI: CI; _properties: Record<string, unknown>;
      _startNodeId: string; _endNodeId: string;
    }> = [];
    for (const orientation of (direction === 'both' ? ['out', 'in'] : [direction]) as Array<'out' | 'in'>) {
      const traversal = await this.traverseCIs([ciId], scope, depth, orientation, false, work);
      for (const edge of traversal.edges) {
        const type = edge.relationship.type;
        const key = JSON.stringify([type, edge.startNodeId, edge.endNodeId]);
        if (seen.has(key)) continue;
        seen.add(key);
        const origin = this.recordToCI(edge.source);
        const neighbor = this.recordToCI(edge.target);
        const originIsStart = edge.startNodeId === origin._id;
        relationships.push({
          _type: type,
          _ci: neighbor,
          _startCI: originIsStart ? origin : neighbor,
          _endCI: originIsStart ? neighbor : origin,
          _properties: edge.relationship.properties,
          _startNodeId: edge.startNodeId,
          _endNodeId: edge.endNodeId,
        });
      }
    }
    return relationships;
  }

  /** One shortest owned path per reachable dependency; never enumerate paths. */
  async getDependencies(
    ciId: string, scope: CIOrganizationScope, depth: number = 5,
    work: CITraversalWork = createCITraversalWork()
  ): Promise<Path[]> {
    return (await this.getDependenciesWithEdges(ciId, scope, depth, work)).paths;
  }

  /** HAP-2030: getDependencies plus every DEPENDS_ON edge the traversal followed, as stored (start -> end); no second traversal. */
  async getDependenciesWithEdges(
    ciId: string, scope: CIOrganizationScope, depth: number = 5,
    work: CITraversalWork = createCITraversalWork()
  ): Promise<{ paths: Path[]; edges: CIEdgeRef[] }> {
    const { paths, edges } = await this.traverseCIs([ciId], scope, depth, 'out', true, work);
    return { paths, edges: edges.map(edgeRef) };
  }

  async impactAnalysis(
    ciId: string, scope: CIOrganizationScope, depth: number = 5,
    work: CITraversalWork = createCITraversalWork()
  ) {
    return (await this.impactAnalysisWithEdges(ciId, scope, depth, work)).nodes;
  }

  /** HAP-2030: impactAnalysis plus every DEPENDS_ON edge the traversal followed, as stored (start -> end); no second traversal. */
  async impactAnalysisWithEdges(
    ciId: string, scope: CIOrganizationScope, depth: number = 5,
    work: CITraversalWork = createCITraversalWork()
  ): Promise<{ nodes: Array<{ _ci: CI; _distance: number }>; edges: CIEdgeRef[] }> {
    const { nodes, edges } = await this.traverseCIs([ciId], scope, depth, 'in', true, work);
    return {
      nodes: nodes.map(({ node, distance }) => ({ _ci: this.recordToCI(node), _distance: distance })),
      edges: edges.map(edgeRef),
    };
  }

  /**
   * Owned DEPENDS_ON subgraph reachable from the root CIs in one direction
   * ('out': what they depend on; 'in': what depends on them), expanded from
   * all roots in one traversal under traverseCIs' bounds, depth included: a
   * graph that continues past `depth` is refused, never cut. Each node carries
   * its shortest-hop distance from the nearest root; each edge points from
   * the dependent CI to the CI it depends on.
   */
  async getDependencyGraph(
    ciIds: string[], scope: CIOrganizationScope, depth: number, direction: 'in' | 'out',
    work: CITraversalWork = createCITraversalWork()
  ): Promise<{ nodes: Array<{ ci: CI; distance: number }>; edges: Array<{ from: string; to: string; type: string }> }> {
    const { nodes, edges } = await this.traverseCIs(ciIds, scope, depth, direction, true, work, true);
    return {
      nodes: nodes.map(({ node, distance }) => ({ ci: this.recordToCI(node), distance })),
      edges: edges.map(edge => ({ from: edge.startNodeId, to: edge.endNodeId, type: edge.relationship.type })),
    };
  }

  private recordToCI(node: any): CI {
    const props = node.properties;
    return {
      _id: props.id,
      external_id: props.external_id,
      name: props.name,
      _type: props.type,
      _status: props.status,
      environment: props.environment,
      _created_at: props.created_at,
      _incarnation_id: props.incarnation_id,
      _updated_at: props.updated_at,
      _discovered_at: props.discovered_at,
      _metadata: parseStoredMetadata(props.metadata),
    };
  }
}

// Singleton instance
let neo4jClient: Neo4jClient | null = null;

export function getNeo4jClient(): Neo4jClient {
  if (!neo4jClient) {
    neo4jClient = new Neo4jClient(
      process.env['NEO4J_URI'] || 'bolt://localhost:7687',
      process.env['NEO4J_USERNAME'] || 'neo4j',
      process.env['NEO4J_PASSWORD'] || 'password'
    );
  }
  return neo4jClient;
}

/** v16 §4.3: every journaling process sweeps eligible pending operations every 15 s. Returns a stop function. */
export function startJournalSweeper(intervalMs = 15_000): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    getNeo4jClient().journal.sweep()
      .catch(() => logger.warn('HP1 journal sweep failed; retrying next interval'))
      .finally(() => { running = false; });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
