// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithQueryClient } from '@/tests/utils/test-utils';
import * as useAIPatternsHook from '@/hooks/useAIPatterns';
import type { AIPattern } from '@/types/ai-patterns';
import { PatternLibrary } from './PatternLibrary';

const auth = vi.hoisted(() => ({ role: 'viewer' }));
vi.mock('@contexts/AuthContext', () => ({ useAuth: () => ({ user: { role: auth.role } }) }));

const pattern = (id: string, status: AIPattern['status'], isActive = false) =>
  ({
    patternId: id, name: `${id} pattern`, category: 'web', detectionCode: '', discoveryCode: '', author: 'a',
    confidenceScore: 0.9, status, isActive, createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z',
    usageCount: 1, successCount: 1, failureCount: 0,
  }) as AIPattern;

beforeEach(() => {
  vi.spyOn(useAIPatternsHook, 'useAIPatterns').mockReturnValue({
    patterns: [pattern('review', 'review'), pattern('approved', 'approved'), pattern('live', 'active', true), pattern('draft', 'draft')],
    loading: false, error: null, loadPatterns: vi.fn(), getPattern: vi.fn(), deletePattern: vi.fn(),
    submitForReview: vi.fn(), approvePattern: vi.fn(), rejectPattern: vi.fn(), activatePattern: vi.fn(),
    deactivatePattern: vi.fn(), validatePattern: vi.fn(),
  } as never);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const row = (id: string) => screen.getByText(`${id} pattern`).closest('tr') as HTMLElement;

// The library is shared: the server refuses submit, approve, reject, activate, deactivate, compile and delete for
// every role (ai-pattern.routes.ts). Every role may view details.
describe.each(['viewer', 'operator', 'admin'])('PatternLibrary as %s', (role) => {
  it('gives View Details only, on every row and in the dialog', async () => {
    auth.role = role;
    renderWithQueryClient(<PatternLibrary />);
    for (const id of ['review', 'approved', 'live', 'draft']) {
      const buttons = within(row(id)).getAllByRole('button');
      expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual(['View Details']);
    }

    await userEvent.click(within(row('review')).getByRole('button', { name: 'View Details' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByRole('button', { name: /approve|activate|delete|compile|submit|reject/i })).toBeNull();
  });
});

// HAP-1951: the page-reset effect sits above the loading early return, so the hook count is the same in both
// renders. A hook below it made React throw "Rendered more hooks than during the previous render" when the list
// arrived.
describe('PatternLibrary loading to loaded', () => {
  it('renders the table when the list arrives after a loading render', () => {
    const base = vi.mocked(useAIPatternsHook.useAIPatterns)();
    vi.mocked(useAIPatternsHook.useAIPatterns).mockReturnValue({ ...base, patterns: [], loading: true });
    const { rerender } = renderWithQueryClient(<PatternLibrary />);
    expect(screen.queryByText('review pattern')).toBeNull();

    vi.mocked(useAIPatternsHook.useAIPatterns).mockReturnValue(base);
    rerender(<PatternLibrary />);
    expect(screen.getByText('review pattern')).toBeInTheDocument();
  });
});
