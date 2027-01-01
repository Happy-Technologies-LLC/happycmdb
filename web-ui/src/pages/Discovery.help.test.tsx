// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-4306: the Discovery help dialog sends integration users to the Connector Catalog.
import { describe, expect, it, vi } from 'vitest';
import type { InternalAxiosRequestConfig } from 'axios';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';

vi.mock('@contexts/AuthContext', () => ({ useAuth: () => ({ user: { role: 'admin' } }) }));

// Every read of the page behind the dialog answers with nothing.
const { default: axios } = await import('axios');
axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => ({
  data: { success: true, data: [] }, status: 200, statusText: '', headers: {}, config, request: {},
});
const { Discovery } = await import('./Discovery');
const { ToastProvider } = await import('../contexts/ToastContext');

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

describe('Discovery help dialog', () => {
  it('names the Connector Catalog and its button lands on /connectors/catalog', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/discovery']}>
        <ToastProvider>
          <Discovery />
          <Where />
        </ToastProvider>
      </MemoryRouter>,
    );

    await user.click(screen.getByRole('button', { name: 'Help' }));
    const dialog = await screen.findByRole('dialog', { name: 'Need to integrate with ITSM or monitoring platforms?' });
    expect(dialog).toHaveTextContent('use the Connector Catalog instead');
    expect(dialog).not.toHaveTextContent('Marketplace');

    await user.click(within(dialog).getByRole('button', { name: 'Go to Connector Catalog' }));

    expect(screen.getByTestId('where')).toHaveTextContent(/^\/connectors\/catalog$/);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
