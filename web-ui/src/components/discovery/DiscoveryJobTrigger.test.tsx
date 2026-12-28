// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithQueryClient } from '@/tests/utils/test-utils';
import DiscoveryJobTrigger from './DiscoveryJobTrigger';

const mockNavigate = vi.hoisted(() => vi.fn());
vi.mock('react-router-dom', async () => ({
  ...(await vi.importActual('react-router-dom')),
  useNavigate: () => mockNavigate,
}));
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => true }));
vi.mock('../../hooks/useCredentials', () => ({
  useCredentials: () => ({ credentials: [], loading: false, error: null, loadCredentials: vi.fn() }),
}));

const onCreateDefinition = vi.fn();

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

const fillAndSave = async () => {
  const user = userEvent.setup();
  renderWithQueryClient(<DiscoveryJobTrigger onCreateDefinition={onCreateDefinition} />);
  await user.type(screen.getByLabelText(/^name/i), 'dmz scan');
  await user.type(screen.getByLabelText(/target ip ranges/i), '192.0.2.0/24');
  await user.click(screen.getByRole('button', { name: 'Create Definition' }));
};

describe('DiscoveryJobTrigger', () => {
  it('saves the definition, then goes to the Definitions tab', async () => {
    onCreateDefinition.mockResolvedValue(undefined);
    await fillAndSave();

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledExactlyOnceWith('/discovery?tab=definitions'));
    expect(onCreateDefinition).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'dmz scan', provider: 'nmap' }),
    );
  });

  it('stays on Ad Hoc when the save fails', async () => {
    onCreateDefinition.mockRejectedValue(new Error('Creation failed'));
    await fillAndSave();

    await waitFor(() => expect(onCreateDefinition).toHaveBeenCalled());
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('goes to the dashboard on Cancel', async () => {
    renderWithQueryClient(<DiscoveryJobTrigger onCreateDefinition={onCreateDefinition} />);

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(mockNavigate).toHaveBeenCalledExactlyOnceWith('/discovery?tab=dashboard');
    expect(onCreateDefinition).not.toHaveBeenCalled();
  });
});
