// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3637: a CycloneDX 1.7 ML-BOM to `ai-model` and `ai-dataset` sync writes, the inverse of ml-bom-export. Pure:
 * parsed BOM in, writes and rejections out. Only top-level `components[]` are read. An absent or blank value is
 * omitted, never filled in (founder ruling 2026-12-26). The writer's own value rules are not repeated here.
 */
import type { AILifecycle } from '@cmdb/common';
import { isStorableString, type AICIWrite } from '@cmdb/database';

/** Largest array or object, and deepest nesting, an upload may hold. */
const MAX_MEMBERS = 1000;
const MAX_DEPTH = 32;
/** Most pairs of array members, n(n-1)/2 summed over every array of an upload. */
const MAX_ARRAY_PAIRS = 2_000_000;

const PROPERTY_PREFIX = 'happycmdb:';
/** The `happycmdb:` properties read per class; every other property is ignored. */
const MODEL_PROPERTIES: readonly string[] = ['profile', 'framework', 'inference_runtime', 'lifecycle'];
const DATASET_PROPERTIES: readonly string[] = ['dataset_id', 'lifecycle'];
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** The parts of a schema-valid BOM this import reads. */
export interface MlBomDocument {
  metadata?: { timestamp?: string };
  components?: Array<{
    type: string;
    name: string;
    version?: string;
    hashes?: Array<{ alg: string; content: string }>;
    properties?: Array<{ name: string; value?: string }>;
  }>;
}

export type MlBomRejectReason = 'missing_natural_key' | 'unstorable_value' | 'duplicate_property' | 'invalid_sha256'
  | 'conflicting_sha256' | 'duplicate_natural_key' | 'refused_by_writer';

/** `index` is the component's position in `components[]`. */
export interface MlBomRejection { index: number; reason: MlBomRejectReason }

export interface MlBomImportPlan {
  writes: Array<{ index: number; write: AICIWrite }>;
  rejected: MlBomRejection[];
  /** Components of a type this import does not read. */
  skipped: number[];
}

/**
 * False for an array or object with more than 1000 members, nesting deeper than 32, or arrays holding more than
 * 2,000,000 pairs of members together. Checked before the schema, whose `uniqueItems` compares an array's members
 * pairwise on the request thread; the walk stops at the first excess.
 */
export function withinMlBomShape(document: unknown): boolean {
  let pairs = 0;
  const within = (value: unknown, depth: number): boolean => {
    if (depth > MAX_DEPTH) {
      return false;
    }
    if (value === null || typeof value !== 'object') {
      return true;
    }
    const members: unknown[] = Array.isArray(value) ? value : Object.values(value);
    if (Array.isArray(value)) {
      pairs += (value.length * (value.length - 1)) / 2;
    }
    return members.length <= MAX_MEMBERS && pairs <= MAX_ARRAY_PAIRS && members.every(member => within(member, depth + 1));
  };
  return within(document, 0);
}

const stated = (value: string | undefined): string | undefined =>
  (value !== undefined && value.trim() !== '' ? value : undefined);

type Component = NonNullable<MlBomDocument['components']>[number];
type Mapped = { write?: AICIWrite; reason?: MlBomRejectReason; key?: string };

function mapComponent(component: Component, isModel: boolean, asOf: string | undefined): Mapped {
  const wanted = isModel ? MODEL_PROPERTIES : DATASET_PROPERTIES;
  const properties = new Map<string, string | undefined>();
  for (const { name, value } of component.properties ?? []) {
    const field = name.startsWith(PROPERTY_PREFIX) ? name.slice(PROPERTY_PREFIX.length) : '';
    if (!wanted.includes(field)) {
      continue;
    }
    if (properties.has(field)) {
      return { reason: 'duplicate_property' };
    }
    properties.set(field, value);
  }
  if ([component.name, component.version, ...properties.values()].some(value => value !== undefined && !isStorableString(value))) {
    return { reason: 'unstorable_value' };
  }
  const version = stated(component.version);
  const naturalKey = isModel
    ? { model_id: stated(component.name), profile: stated(properties.get('profile')) }
    : { dataset_id: stated(properties.get('dataset_id')), dataset_version: version };
  const keyValues = Object.values(naturalKey);
  if (keyValues.includes(undefined)) {
    return { reason: 'missing_natural_key' };
  }
  const cls = isModel ? 'ai-model' : 'ai-dataset';
  const key = JSON.stringify([cls, ...keyValues]);

  const digests = new Set(isModel
    ? (component.hashes ?? []).filter(hash => hash.alg === 'SHA-256').map(hash => hash.content.toLowerCase())
    : []);
  if ([...digests].some(digest => !SHA256_HEX.test(digest))) {
    return { key, reason: 'invalid_sha256' };
  }
  if (digests.size > 1) {
    return { key, reason: 'conflicting_sha256' };
  }
  const [digest] = digests;

  const optional = isModel ? {
    model_version: version,
    weights_hash: digest === undefined ? undefined : `sha256:${digest}`,
    framework: stated(properties.get('framework')),
    inference_runtime: stated(properties.get('inference_runtime')),
  } : {};
  const attributes = Object.fromEntries(Object.entries({ ...naturalKey, ...optional, ml_bom_as_of: asOf })
    .filter((entry): entry is [string, string] => entry[1] !== undefined));
  const lifecycle = stated(properties.get('lifecycle'));
  return {
    key,
    write: {
      class: cls,
      // A model is named as the C4 sync names it.
      name: isModel ? `${attributes['model_id']} (${attributes['profile']})` : component.name,
      // The writer refuses any value but `live` and `retired`.
      ...(lifecycle !== undefined && { lifecycle: lifecycle as AILifecycle }),
      attributes,
    },
  };
}

export function planMlBomImport(bom: MlBomDocument): MlBomImportPlan {
  const asOf = stated(bom.metadata?.timestamp);
  const plan: MlBomImportPlan = { writes: [], rejected: [], skipped: [] };
  const mapped: Array<Mapped & { index: number }> = [];
  const keys = new Map<string, number>();
  (bom.components ?? []).forEach((component, index) => {
    if (component.type !== 'machine-learning-model' && component.type !== 'data') {
      plan.skipped.push(index);
      return;
    }
    const result = mapComponent(component, component.type === 'machine-learning-model', asOf);
    if (result.key !== undefined) {
      keys.set(result.key, (keys.get(result.key) ?? 0) + 1);
    }
    mapped.push({ index, ...result });
  });
  for (const { index, write, reason, key } of mapped) {
    // Components naming one CI are all rejected: none of them is the one to write.
    const rejection = reason ?? (keys.get(key) > 1 ? 'duplicate_natural_key' : undefined);
    if (rejection !== undefined) {
      plan.rejected.push({ index, reason: rejection });
    } else {
      plan.writes.push({ index, write });
    }
  }
  return plan;
}
