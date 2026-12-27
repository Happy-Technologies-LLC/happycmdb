// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3637: CycloneDX 1.7 ML-BOM of `ai-model` and `ai-dataset` CIs. Pure: CI node properties in, BOM out.
 * A field that is absent, blank, not a string or not representable in CycloneDX is omitted, never invented or
 * emitted empty. The schema it follows is vendored in `rest/routes/__tests__/fixtures/cyclonedx-1.7/`.
 */
import { randomUUID } from 'crypto';

export const ML_BOM_CI_TYPES = ['ai-model', 'ai-dataset'] as const;
export const ML_BOM_MEDIA_TYPE = 'application/vnd.cyclonedx+json; version=1.7';

const WEIGHTS_DIGEST = /^sha256:[0-9a-f]{64}$/;
/** `component.version` bound of the 1.7 schema. The sync writer stores a `dataset_version` of up to 4096. */
const MAX_VERSION_LENGTH = 1024;

type CIProperties = Readonly<Record<string, unknown>>;

export interface MlBomComponent {
  type: 'machine-learning-model' | 'data';
  'bom-ref'?: string;
  name?: string;
  version?: string;
  hashes?: Array<{ alg: 'SHA-256'; content: string }>;
  properties?: Array<{ name: string; value: string }>;
}

export interface MlBom {
  bomFormat: 'CycloneDX';
  specVersion: '1.7';
  serialNumber: string;
  version: 1;
  metadata: { timestamp: string };
  components?: MlBomComponent[];
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function component(ci: CIProperties): MlBomComponent {
  const isModel = ci['type'] === 'ai-model';
  const id = text(ci['id']);
  // `name` is required by the schema; the sync writer requires a non-blank model_id and CI name.
  const name = text(ci[isModel ? 'model_id' : 'name']);
  const version = text(ci[isModel ? 'model_version' : 'dataset_version']);
  const weights = isModel ? text(ci['weights_hash']) : undefined;
  const properties = (isModel
    ? ['profile', 'framework', 'inference_runtime', 'lifecycle', 'authoritative_source']
    : ['dataset_id', 'lifecycle', 'authoritative_source']
  ).flatMap(field => {
    const value = text(ci[field]);
    return value === undefined ? [] : [{ name: `happycmdb:${field}`, value }];
  });
  return {
    type: isModel ? 'machine-learning-model' : 'data',
    ...(id !== undefined && { 'bom-ref': id }),
    ...(name !== undefined && { name }),
    ...(version !== undefined && version.length <= MAX_VERSION_LENGTH && { version }),
    ...(weights !== undefined && WEIGHTS_DIGEST.test(weights)
      && { hashes: [{ alg: 'SHA-256', content: weights.slice('sha256:'.length) }] }),
    ...(properties.length > 0 && { properties }),
  };
}

/** `cis` are `ai-model` and `ai-dataset` node properties, in the order the components are listed. */
export function buildMlBom(cis: readonly CIProperties[]): MlBom {
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.7',
    serialNumber: `urn:uuid:${randomUUID()}`,
    version: 1,
    metadata: { timestamp: new Date().toISOString() },
    ...(cis.length > 0 && { components: cis.map(component) }),
  };
}
