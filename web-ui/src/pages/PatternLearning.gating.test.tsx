// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import PatternLearning from './PatternLearning';

const auth = vi.hoisted(() => ({ role: 'viewer' }));
vi.mock('@contexts/AuthContext', () => ({ useAuth: () => ({ user: { role: auth.role } }) }));

vi.mock('@/components/ai/PatternLearningOverview', () => ({ PatternLearningOverview: () => <div>Overview view</div> }));
vi.mock('@/components/ai/PatternLibrary', () => ({ PatternLibrary: () => <div>Library view</div> }));
vi.mock('@/components/ai/DiscoverySessionsView', () => ({ DiscoverySessionsView: () => <div>Sessions view</div> }));
vi.mock('@/components/ai/CostAnalyticsDashboard', () => ({ CostAnalyticsDashboard: () => <div>Cost view</div> }));

afterEach(cleanup);

const mount = () =>
  render(
    <MemoryRouter>
      <PatternLearning />
    </MemoryRouter>,
  );

// POST /ai/patterns/compile is refused for every role (ai-pattern.routes.ts).
describe.each(['viewer', 'operator', 'admin'])('PatternLearning page as %s', (role) => {
  it('says the shared library is read-only, offers no compile control and opens each view', async () => {
    auth.role = role;
    const user = userEvent.setup();
    mount();
    expect(screen.getByRole('heading', { name: 'AI Pattern Learning' })).toBeInTheDocument();
    expect(screen.getByText(/shared pattern library is read-only/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /compile/i })).toBeNull();

    for (const [tab, view] of [
      ['Pattern Library', 'Library view'],
      ['Discovery Sessions', 'Sessions view'],
      ['Cost Analytics', 'Cost view'],
    ]) {
      await user.click(screen.getByRole('tab', { name: tab }));
      expect(screen.getByText(view!)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /compile/i })).toBeNull();
    }
  });
});
