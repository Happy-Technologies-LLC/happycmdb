// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Design-system Badge tones for drift results. The DS `Badge` owns its colours;
 * callers pick a semantic tone and never pass colour classes (the DS `cn` does
 * not merge conflicting Tailwind classes, so a caller `bg-*` would only win by
 * stylesheet order).
 */
export type DriftBadgeTone = 'danger' | 'warning' | 'info' | 'success' | 'neutral';

/** Tone of a drift score (0-100): 80+ danger, 30-79 warning, below 30 success. */
export function driftScoreTone(score: number): DriftBadgeTone {
  if (score >= 80) return 'danger';
  if (score >= 30) return 'warning';
  return 'success';
}

/** Tone of a drifted field's severity. */
export function driftSeverityTone(severity: string): DriftBadgeTone {
  switch (severity) {
    case 'critical':
      return 'danger';
    case 'high':
      return 'warning';
    case 'medium':
      return 'info';
    default:
      return 'neutral';
  }
}
