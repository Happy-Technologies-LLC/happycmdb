// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-4304: the CI list page's button leads to Inventory, and says so.
import { describe, expect, it, vi } from 'vitest';
import type { InternalAxiosRequestConfig } from 'axios';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

vi.mock('@contexts/AuthContext', () => ({ useAuth: () => ({ user: { role: 'operator' } }) }));

const { default: axios } = await import('axios');
axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => ({
  data: { success: true, data: [], pagination: { total: 0, page: 1, limit: 20, totalPages: 0 } },
  status: 200,
  statusText: '',
  headers: {},
  config,
  request: {},
});

const { default: CIListPage } = await import('./CIList');

describe('CI list page', () => {
  it('offers "Manage in Inventory", which goes to the inventory', async () => {
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={['/cis']}>
          <Routes>
            <Route path="/cis" element={<CIListPage />} />
            <Route path="/inventory" element={<p>inventory page</p>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );

    expect(screen.queryByRole('button', { name: 'Manage CIs' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Manage in Inventory' }));
    expect(screen.getByText('inventory page')).toBeInTheDocument();
  });
});
