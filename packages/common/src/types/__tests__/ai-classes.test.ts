// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3637: the source-owned AI CI class list, the topology ring table and the Cypher label allow-list describe the
 * same classes, and the ai-model five-field minimum reports exactly what is missing.
 */
import { VALID_NODE_LABELS, validateNodeLabel } from '../../security/cypher-validators';
import { AI_MODEL_MINIMUM_FIELDS, SOURCE_OWNED_CI_TYPES, aiModelMinimumGaps, isSourceOwnedCIType } from '../ci.types';
import { TOPOLOGY_CATEGORY_BY_TYPE } from '../topology.types';

const label = (cls: string) => cls.replace(/-/g, '_');

describe('source-owned AI classes', () => {
  it.each([...SOURCE_OWNED_CI_TYPES])('%s has a topology ring, a Cypher label and is recognised as source-owned in every spelling', cls => {
    expect(TOPOLOGY_CATEGORY_BY_TYPE[cls]).toBeDefined();
    expect(VALID_NODE_LABELS).toContain(label(cls));
    expect(validateNodeLabel(label(cls))).toBeTruthy();
    for (const spelling of [cls, label(cls), cls.toUpperCase().replace(/-/g, '_')]) expect(isSourceOwnedCIType(spelling)).toBe(true);
  });

  it('puts agents and MCP servers in the apps ring and datasets in the data ring', () => {
    expect([TOPOLOGY_CATEGORY_BY_TYPE['ai-agent'], TOPOLOGY_CATEGORY_BY_TYPE['mcp-server'], TOPOLOGY_CATEGORY_BY_TYPE['ai-dataset']])
      .toEqual(['apps', 'apps', 'data']);
  });

  it('lists the three HAP-3637 classes beside the four HAP-1442 classes', () => {
    expect([...SOURCE_OWNED_CI_TYPES].sort()).toEqual(['agent-release', 'ai-agent', 'ai-dataset', 'ai-deployment', 'ai-model', 'cell', 'mcp-server']);
  });

  it('does not treat a plain class as source-owned', () => {
    for (const plain of ['server', 'application', 'ai_agents', 'ai-agent-x']) expect(isSourceOwnedCIType(plain)).toBe(false);
  });
});

describe('aiModelMinimumGaps', () => {
  const full = { model_id: 'model-1', model_version: '1.2.0', weights_hash: `sha256:${'a'.repeat(64)}`, framework: 'pytorch',
    inference_runtime: 'vllm' };

  it('names the five minimum fields', () => {
    expect([...AI_MODEL_MINIMUM_FIELDS]).toEqual(['model_id', 'model_version', 'weights_hash', 'framework', 'inference_runtime']);
  });

  it('is empty when all five are present', () => {
    expect(aiModelMinimumGaps(full)).toEqual([]);
  });

  it('reports every field of a C4-only model (model_id and profile) except model_id', () => {
    expect(aiModelMinimumGaps({ model_id: 'model-1', profile: 'default' }))
      .toEqual(['model_version', 'weights_hash', 'framework', 'inference_runtime']);
  });

  it('reports absent, null and blank fields and nothing else', () => {
    expect(aiModelMinimumGaps({ ...full, framework: null, inference_runtime: '  ', model_version: '' })).toEqual(['model_version', 'framework', 'inference_runtime']);
    expect(aiModelMinimumGaps({})).toEqual([...AI_MODEL_MINIMUM_FIELDS]);
  });
});
