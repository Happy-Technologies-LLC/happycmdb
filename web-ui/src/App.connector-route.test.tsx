// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-4302: /connectors/:id opens the connector configuration, and /connectors/catalog still opens the catalog. The
// real App in the providers main.tsx gives it; only the server is played (axios adapter for REST, fetch for GraphQL).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const jwtLike = () => {
  const now = Math.floor(Date.now() / 1000);
  return [btoa(JSON.stringify({ alg: 'HS256' })), btoa(JSON.stringify({ iat: now, exp: now + 900 })), 'sig'].join('.');
};

axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
  const url = String(config.url);
  const reply = (status: number, data: unknown) => {
    const response = { data, status, statusText: '', headers: {}, config, request: {} };
    if (status < 400) return response;
    throw new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', config, {}, response);
  };
  if (url.endsWith('/auth/refresh')) {
    return reply(200, { success: true, data: { _accessToken: jwtLike(), _expiresIn: 900 } });
  }
  if (url.endsWith('/auth/me')) {
    return reply(200, { success: true, data: { _userId: 'u-1', _username: 'alice', _role: 'viewer' } });
  }
  return reply(404, { success: false, message: 'Not found' });
};

const configuration = {
  id: 'cfg-1', name: 'Routed ServiceNow', description: null, connectorType: 'servicenow', enabled: true,
  schedule: null, scheduleEnabled: false, enabledResources: [], maxRetries: 3, retryDelaySeconds: 30,
  continueOnError: true, notificationOnSuccess: false, notificationOnFailure: true,
  createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-02T00:00:00Z', createdBy: null,
  connector: {
    id: 'c-1', connectorType: 'servicenow', name: 'ServiceNow', description: null, installedVersion: '1.0.0',
    resources: [],
  },
  runs: [],
  metrics: null,
};
let configurationIds: string[];

vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
  const { operationName, variables } = JSON.parse(String(init.body));
  if (operationName === 'ConnectorConfiguration') configurationIds.push(variables.id);
  const body =
    operationName === 'ConnectorConfiguration'
      ? { data: { connectorConfiguration: configuration } }
      : { data: null, errors: [{ message: 'Not served in this test' }] };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
});

// Dynamic on purpose: the HTTP clients must be created after the adapter and fetch are set.
const { default: App } = await import('./App');
const { AuthProvider } = await import('./contexts/AuthContext');
const { ThemeProvider } = await import('@contexts/ThemeContext');

const open = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AuthProvider>
          <ThemeProvider>
            <App />
          </ThemeProvider>
        </AuthProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );

beforeEach(() => {
  configurationIds = [];
});

describe('connector routes', () => {
  it('/connectors/:id opens the configuration of that id', async () => {
    open('/connectors/cfg-1');

    expect(await screen.findByRole('heading', { level: 1, name: 'Routed ServiceNow' }, { timeout: 10_000 }))
      .toBeInTheDocument();
    expect(configurationIds).toEqual(['cfg-1']);
  });

  it('/connectors/catalog still opens the catalog, not a configuration called "catalog"', async () => {
    open('/connectors/catalog');

    expect(await screen.findByRole('heading', { level: 1, name: 'Connector Catalog' }, { timeout: 10_000 }))
      .toBeInTheDocument();
    expect(configurationIds).toEqual([]);
  });
});
