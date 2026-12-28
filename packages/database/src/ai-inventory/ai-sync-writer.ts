// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-1442 (AAI S1): the only writer of the source-owned AI CI classes (design brief §4, A1). Each upsert is one
 * journaled Neo4jClient write (createCI or updateCIProperties) holding SOURCE_OWNED_WRITE, by actor `sync:<stream>`
 * with the explicit actor type `system` (HAP-1608), so it appends exactly one hash-chained audit_log row. The CI id is
 * derived from the organization, class and natural key, so a second write of the same key updates the CI instead of
 * creating another.
 * HAP-1444 (AAI S2): a write whose source fields all equal the stored ones (the stream's as-of stamp aside) is
 * `unchanged` and writes nothing; `link` adds a stream's relationship once, and nothing here deletes.
 */
import { createHash } from 'crypto';
import { ciIncarnationId } from '@cmdb/common';
import { isInt } from 'neo4j-driver';
import type { AILifecycle, AuthoritativeSource, CIInput, SourceOwnedCIType } from '@cmdb/common';
import { JournalAbortedError } from '../journal/journal';
import type { Neo4jClient } from '../neo4j/client';
import { SOURCE_OWNED_WRITE } from '../neo4j/source-owned-grant';

export type AISyncStream = 'c4_releases' | 'c8_cells' | 'c8_admissions' | 'ml_bom' | 'mcp_discovery' | 'a2a_discovery';
export type AIAttributeValue = string | number | boolean | null | readonly string[];

export interface AICIWrite {
  class: SourceOwnedCIType;
  name: string;
  lifecycle?: AILifecycle;
  /** Source fields stored as top-level CI properties; the class's natural key fields are required. */
  attributes: Record<string, AIAttributeValue>;
  /** Source fields written only when the CI is created (e.g. ai-model first_seen_release). */
  createOnly?: Record<string, AIAttributeValue>;
}

/**
 * Which classes a stream writes, the source of record it speaks for, the relationships it may add and the as-of
 * attribute an unchanged comparison ignores (a newer source read of the same data is not a change). A `fromFile`
 * stream writes what a person uploads (HAP-3637, founder ruling 2026-12-26): it never takes over a CI another source
 * holds, and its create invents no lifecycle.
 */
const STREAMS: Record<AISyncStream, { source: AuthoritativeSource; classes: readonly SourceOwnedCIType[];
  links: readonly { type: string; from: SourceOwnedCIType; to: SourceOwnedCIType }[]; asOf?: string; fromFile?: true }> = {
  c4_releases: { source: 'happylab-c4', classes: ['agent-release', 'ai-model'], asOf: 'c4_as_of',
    links: [{ type: 'USES', from: 'agent-release', to: 'ai-model' }] },
  c8_cells: { source: 'hivecell-c8', classes: ['cell'], asOf: 'c8_as_of', links: [] },
  c8_admissions: { source: 'hivecell-c8', classes: ['ai-deployment'], links: [] },
  ml_bom: { source: 'cyclonedx-ml-bom', classes: ['ai-model', 'ai-dataset'], asOf: 'ml_bom_as_of', links: [], fromFile: true },
  // HAP-3637: no producer yet; each stream is its class's authoritative source.
  mcp_discovery: { source: 'mcp-discovery', classes: ['mcp-server'], asOf: 'mcp_as_of', links: [] },
  a2a_discovery: { source: 'a2a-discovery', classes: ['ai-agent'], asOf: 'a2a_as_of', links: [] },
};

/** Natural key fields per class (brief §4): one CI per key per organization. */
const NATURAL_KEYS: Record<SourceOwnedCIType, readonly string[]> = {
  'agent-release': ['release_digest'],
  'ai-model': ['model_id', 'profile'],
  'cell': ['cell_id'],
  'ai-deployment': ['cell_id', 'release_digest'],
  'ai-agent': ['agent_url'],
  'mcp-server': ['server_url'],
  'ai-dataset': ['dataset_id', 'dataset_version'],
};

/** Natural key fields whose value is an endpoint URL. */
const URL_KEY_FIELDS: readonly string[] = ['agent_url', 'server_url'];
/** `ai-model` minimum fields (HAP-3637) validated when present: a bounded non-blank string, `weights_hash` a digest. */
const MODEL_TEXT_FIELDS: readonly string[] = ['model_version', 'framework', 'inference_runtime'];

/** Properties the writer or createCI owns; a source attribute may not set them. */
const RESERVED: readonly string[] = ['id', 'organization_id', 'type', 'ci_type', 'name', 'status', 'environment', 'metadata',
  'external_id', 'incarnation_id', 'created_at', 'updated_at', 'discovered_at', 'discovery_provider', 'authoritative_source',
  'lifecycle', 'op_id', 'reconciliation_op_id', 'organizationid'];
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export class AISyncWriteRefused extends Error {
  constructor(reason: string) {
    super(`AI sync write refused: ${reason}`);
    this.name = 'AISyncWriteRefused';
  }
}

/** A `fromFile` write names a CI whose `authoritative_source` is not its own (`holdingSource` null: it states none). */
export class AISyncSourceConflict extends AISyncWriteRefused {
  constructor(readonly ciId: string, readonly holdingSource: string | null) {
    super(`CI ${ciId} is held by another source`);
    this.name = 'AISyncSourceConflict';
  }
}

/** The refusal of a `fromFile` write over the CI `current`, or null when the stream may write it. */
function sourceConflict(stream: AISyncStream, ciId: string, current: Record<string, unknown>): AISyncSourceConflict | null {
  const { source, fromFile } = STREAMS[stream];
  const holder = current['authoritative_source'];
  return fromFile !== true || holder === source ? null : new AISyncSourceConflict(ciId, typeof holder === 'string' ? holder : null);
}

function storableAttributes(attributes: Record<string, AIAttributeValue>): Record<string, AIAttributeValue> {
  for (const [field, value] of Object.entries(attributes)) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(field) || RESERVED.includes(field)) throw new AISyncWriteRefused(`attribute ${field}`);
    const text = (v: unknown) => typeof v === 'string' && v.length <= 4096;
    const storable = value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
      || text(value) || (Array.isArray(value) && value.length <= 256 && value.every(text));
    if (!storable) throw new AISyncWriteRefused(`attribute ${field} value`);
  }
  return attributes;
}

/** An absolute http(s) URL without userinfo, query or fragment, at most 2048 characters. */
function isEndpointUrl(value: string): boolean {
  if (value.length > 2048 || /\s/.test(value) || /[?#]/.test(value) || /^[a-z]+:\/\/[^/]*@/i.test(value)) {
    return false;
  }
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '' && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

function validateModelMinimum(attributes: Record<string, AIAttributeValue>): void {
  for (const field of MODEL_TEXT_FIELDS) {
    const value = attributes[field];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== 'string' || value.trim() === '' || value.length > 256) {
      throw new AISyncWriteRefused(`attribute ${field} value`);
    }
  }
  const hash = attributes['weights_hash'];
  if (hash !== undefined && (typeof hash !== 'string' || !DIGEST.test(hash))) {
    throw new AISyncWriteRefused('attribute weights_hash value');
  }
}

function validatedProperties(stream: AISyncStream, write: AICIWrite): { key: string[]; properties: Record<string, AIAttributeValue> } {
  const route = Object.hasOwn(STREAMS, stream) ? STREAMS[stream] : undefined;
  if (!route?.classes.includes(write.class)) throw new AISyncWriteRefused(`stream ${String(stream)} does not write ${String(write.class)}`);
  if (typeof write.name !== 'string' || !write.name.trim() || write.name.length > 500) throw new AISyncWriteRefused('name');
  if (write.lifecycle !== undefined && write.lifecycle !== 'live' && write.lifecycle !== 'retired') throw new AISyncWriteRefused('lifecycle');
  storableAttributes(write.attributes);
  const key = NATURAL_KEYS[write.class].map(field => {
    const value = write.attributes[field];
    if (typeof value !== 'string' || !value.trim() || (field === 'release_digest' && !DIGEST.test(value))
      || (URL_KEY_FIELDS.includes(field) && !isEndpointUrl(value))) {
      throw new AISyncWriteRefused(`natural key ${field}`);
    }
    return value;
  });
  if (write.class === 'ai-model') {
    // createOnly values are stored on create too, so the minimum fields are validated there as well.
    validateModelMinimum(write.attributes);
    validateModelMinimum(write.createOnly ?? {});
  }
  // The lifecycle is written only when the source states it; an update without one keeps the stored value (HAP-1604 A1).
  return { key, properties: { ...write.attributes, authoritative_source: route.source,
    ...(write.lifecycle !== undefined ? { lifecycle: write.lifecycle } : {}) } };
}

/**
 * A stored Neo4j value equals the value a write would set (integers come back as neo4j Integer, lists as arrays, and
 * Neo4j stores no null, so a null is equal to an absent property).
 */
function sameValue(stored: unknown, next: AIAttributeValue | undefined): boolean {
  if (Array.isArray(next)) return Array.isArray(stored) && stored.length === next.length && next.every((v, i) => stored[i] === v);
  if (isInt(stored)) return typeof next === 'number' && stored.toNumber() === next;
  if (next === null) return stored === null || stored === undefined;
  return stored === next;
}

/** The CI id of one natural key: a stable hash of organization, class and key, so every write of a key meets one CI. */
function ciIdOf(organizationId: string, cls: SourceOwnedCIType, key: readonly string[]): string {
  return `ai_${createHash('sha256').update(JSON.stringify([organizationId, cls, ...key])).digest('hex').slice(0, 32)}`;
}

/** Everything `upsert` checks before it writes: the values, the CI id of the natural key and the CI's class. */
function preparedWrite(organizationId: string, stream: AISyncStream, write: AICIWrite): {
  ciId: string; properties: Record<string, AIAttributeValue>; createOnly: Record<string, AIAttributeValue> } {
  const { key, properties } = validatedProperties(stream, write);
  const createOnly = storableAttributes(write.createOnly ?? {});
  return { ciId: ciIdOf(organizationId, write.class, key), properties, createOnly };
}

export class AISyncWriter {
  constructor(private readonly neo4j: Neo4jClient) {}

  /**
   * What `upsert` would meet, with reads only: the same refusals, the CI id of the natural key and, for a `fromFile`
   * stream, the conflict with the source that holds it (null when the CI is absent or the stream's own).
   */
  async inspect(organizationId: string, stream: AISyncStream, write: AICIWrite):
    Promise<{ ciId: string; conflict: AISyncSourceConflict | null }> {
    const { ciId } = preparedWrite(organizationId, stream, write);
    const existing = await this.existingCI(organizationId, ciId, write.class);
    return { ciId, conflict: existing === null ? null : sourceConflict(stream, ciId, existing) };
  }

  private async existingCI(organizationId: string, ciId: string, cls: SourceOwnedCIType): Promise<Record<string, unknown> | null> {
    const existing = await this.neo4j.getCIProperties(ciId, organizationId);
    if (existing !== null && existing['type'] !== cls) {
      throw new AISyncWriteRefused(`CI ${ciId} is not a ${cls}`);
    }
    return existing;
  }

  /**
   * Create the CI of this natural key, or update it in place; one journaled write, one audit row. `unchanged` (no write,
   * no audit row) when every property it would set already holds that value, the stream's as-of attribute aside.
   * A `fromFile` stream throws AISyncSourceConflict instead of touching a CI another source holds, also when that source
   * took the CI after this call read it: the update's plan checks the holder again under the journal slot.
   */
  async upsert(organizationId: string, stream: AISyncStream, write: AICIWrite): Promise<{ ciId: string; action: 'created' | 'updated' | 'unchanged' }> {
    const { ciId, properties, createOnly } = preparedWrite(organizationId, stream, write);
    const { asOf, fromFile } = STREAMS[stream];
    const actor = `sync:${stream}`;
    const assertOwn = (current: Record<string, unknown>): void => {
      const conflict = sourceConflict(stream, ciId, current);
      if (conflict !== null) {
        throw conflict;
      }
    };
    let existing = await this.existingCI(organizationId, ciId, write.class);
    if (!existing) {
      const ci: CIInput = { _id: ciId, name: write.name, _type: write.class };
      try {
        await this.neo4j.createCI(ci, organizationId, actor, { grant: SOURCE_OWNED_WRITE,
          properties: { ...(fromFile === true ? {} : { lifecycle: 'live' }), ...createOnly, ...properties } }, 'system');
        return { ciId, action: 'created' };
      } catch (error) {
        // ci_id_unique: a concurrent write of the same key created it first; this write becomes its update.
        if (!(error instanceof JournalAbortedError)) throw error;
      }
      if (fromFile === true) {
        existing = await this.existingCI(organizationId, ciId, write.class);
      }
    }
    if (existing !== null) {
      assertOwn(existing);
    }
    const next: Record<string, AIAttributeValue> = { name: write.name, ...properties };
    if (existing && Object.entries(next).every(([field, value]) => field === asOf || sameValue(existing[field], value))) {
      return { ciId, action: 'unchanged' };
    }
    const updated = await this.neo4j.updateCIProperties(ciId, next, organizationId, actor, SOURCE_OWNED_WRITE, 'system',
      fromFile === true ? assertOwn : undefined);
    if (!updated) throw new AISyncWriteRefused(`CI ${ciId} is missing`);
    return { ciId, action: 'updated' };
  }

  /**
   * Retire the CI of this natural key the source stopped serving: one journaled update of `lifecycle: retired` and the
   * stream's as-of attribute, by `sync:<stream>` (actor type `system`). An absent CI is `missing` (never created), an
   * already retired one `unchanged` (no write, no audit row). Nothing deletes.
   */
  async retire(organizationId: string, stream: AISyncStream, cls: SourceOwnedCIType, naturalKey: string, asOfValue: string):
    Promise<'retired' | 'unchanged' | 'missing'> {
    const route = Object.hasOwn(STREAMS, stream) ? STREAMS[stream] : undefined;
    if (route === undefined || !route.classes.includes(cls)) {
      throw new AISyncWriteRefused(`stream ${String(stream)} does not write ${String(cls)}`);
    }
    if (NATURAL_KEYS[cls].length !== 1 || typeof naturalKey !== 'string' || naturalKey === '') {
      throw new AISyncWriteRefused('natural key');
    }
    const ciId = ciIdOf(organizationId, cls, [naturalKey]);
    const existing = await this.neo4j.getCIProperties(ciId, organizationId);
    if (existing === null) {
      return 'missing';
    }
    if (existing['type'] !== cls) {
      throw new AISyncWriteRefused(`CI ${ciId} is not a ${cls}`);
    }
    if (existing['lifecycle'] === 'retired') {
      return 'unchanged';
    }
    const changes: Record<string, AIAttributeValue> = { lifecycle: 'retired' };
    if (route.asOf !== undefined) {
      changes[route.asOf] = asOfValue;
    }
    const updated = await this.neo4j.updateCIProperties(ciId, changes, organizationId, `sync:${stream}`, SOURCE_OWNED_WRITE, 'system');
    if (updated === null) {
      throw new AISyncWriteRefused(`CI ${ciId} is missing`);
    }
    return 'retired';
  }

  /**
   * Add the stream's `type` relationship between two of this organization's AI CIs once. One journaled relationship write by
   * `sync:<stream>` (actor type `system`); there is no unlink.
   * HAP-2030: an existing edge is `unchanged` (no graph write, no audit row), but the source still sees it, so it gets one
   * `static_observed` `supports` receipt per REOBSERVATION_THROTTLE_HOURS (`reobserved`): without it an edge older than the
   * 7-day window would read stale while the sync still reports it. A recent receipt makes this a cheap read and no journal
   * operation; an unthrottled edge takes the journaled path, which decides the throttle again under the endpoint slots.
   */
  async link(organizationId: string, stream: AISyncStream, fromCiId: string, type: string, toCiId: string): Promise<'created' | 'unchanged' | 'reobserved'> {
    const route = Object.hasOwn(STREAMS, stream) ? STREAMS[stream] : undefined;
    const allowed = route?.links.find(link => link.type === type);
    if (!allowed) throw new AISyncWriteRefused(`stream ${String(stream)} does not link ${String(type)}`);
    const [from, to] = await Promise.all([fromCiId, toCiId].map(id => this.neo4j.getCIProperties(id, organizationId)));
    if (from?.['type'] !== allowed.from || to?.['type'] !== allowed.to) throw new AISyncWriteRefused(`${type} needs ${allowed.from} -> ${allowed.to}`);
    const evidence = { evidenceClass: 'static_observed', sourceName: 'ai_sync', sourceId: stream, method: 'ai_sync' } as const; // an inventory states the link
    if (await this.neo4j.relationshipExists(organizationId, fromCiId, type, toCiId)) {
      // A legacy CI without an incarnation has no receipt to find: it goes to the journaled path, which assigns one.
      const fromIncarnation = ciIncarnationId(from);
      const toIncarnation = ciIncarnationId(to);
      if (fromIncarnation && toIncarnation && await this.neo4j.hasRecentObservation(organizationId, fromCiId, toCiId, type,
        fromIncarnation, toIncarnation, evidence)) return 'unchanged';
      const outcome = await this.neo4j.reobserveRelationship(fromCiId, toCiId, type, organizationId, `sync:${stream}`,
        SOURCE_OWNED_WRITE, evidence);
      if (outcome !== 'missing') return outcome === 'reobserved' ? 'reobserved' : 'unchanged';
      // The edge or an endpoint vanished since the check: create it below (a vanished endpoint still ends in a refusal).
    }
    const written = await this.neo4j.writeRelationship('relationship_create', fromCiId, toCiId, type, organizationId, `sync:${stream}`,
      {}, SOURCE_OWNED_WRITE, 'system', undefined, evidence);
    if (!written) throw new AISyncWriteRefused(`${type} endpoint is missing`);
    return 'created';
  }

  /** This organization's natural-key values of a single-key class (e.g. every held release_digest), in key order. */
  async heldKeys(organizationId: string, cls: SourceOwnedCIType): Promise<string[]> {
    const [field] = NATURAL_KEYS[cls];
    if (NATURAL_KEYS[cls].length !== 1 || !field) throw new AISyncWriteRefused(`${cls} has a composite key`);
    const keys: string[] = [];
    for (let page = await this.neo4j.listOwnedKeys(organizationId, cls, field, ''); page.length;
      page = await this.neo4j.listOwnedKeys(organizationId, cls, field, page.at(-1)!)) keys.push(...page);
    return keys;
  }

  /** The id of this organization's CI of a single-key class and natural key, or null when it holds none. Writes nothing. */
  async findCiId(organizationId: string, cls: SourceOwnedCIType, naturalKey: string): Promise<string | null> {
    if (NATURAL_KEYS[cls].length !== 1) {
      throw new AISyncWriteRefused(`${cls} has a composite key`);
    }
    const ciId = ciIdOf(organizationId, cls, [naturalKey]);
    const existing = await this.neo4j.getCIProperties(ciId, organizationId);
    return existing?.['type'] === cls ? ciId : null;
  }
}
