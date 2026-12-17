// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from 'vitest';
import { screen } from '@testing-library/react';
import { render } from '@/tests/utils/test-utils';
import { KPICard } from './KPICard';

// The trend chip is a design-system Badge: its tone comes from the DS variant
// (success/danger/neutral), never from caller colour classes.
const chipOf = (text: string) => screen.getByText(text).closest('span.rounded-\\[var\\(--hh-radius-pill\\)\\]') as HTMLElement;

describe('KPICard trend chip', () => {
  it.each([
    ['up', '--hh-success-text'],
    ['down', '--hh-error-text'],
    ['stable', '--hh-text-muted'],
  ] as const)('renders the %s trend with the DS tone using %s', (trend, token) => {
    render(<KPICard title="CIs" value={10} trend={trend} trendValue={5} />);
    const chip = chipOf('+5%');
    expect(chip.className).toContain(token);
    expect(chip.className).not.toMatch(/\btext-(success|danger|ink-soft)\b/);
  });
});
