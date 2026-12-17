// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from 'vitest';
import { driftScoreTone, driftSeverityTone } from './driftTones';

describe('driftTones', () => {
  it('maps a drift score to a semantic tone at each band edge', () => {
    expect(driftScoreTone(100)).toBe('danger');
    expect(driftScoreTone(80)).toBe('danger');
    expect(driftScoreTone(79)).toBe('warning');
    expect(driftScoreTone(30)).toBe('warning');
    expect(driftScoreTone(29)).toBe('success');
    expect(driftScoreTone(0)).toBe('success');
  });

  it('maps severities to distinct tones and unknown severities to neutral', () => {
    expect(driftSeverityTone('critical')).toBe('danger');
    expect(driftSeverityTone('high')).toBe('warning');
    expect(driftSeverityTone('medium')).toBe('info');
    expect(driftSeverityTone('low')).toBe('neutral');
    expect(driftSeverityTone('something-else')).toBe('neutral');
  });
});
