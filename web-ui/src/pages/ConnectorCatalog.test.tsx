// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
//
// Connector catalog: registry discovery, deployment-only connector code lifecycle, and (HAP-4306) the deployed
// connectors with deploy, run and delete for users with `write`.

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { Toaster } from 'sonner';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { ForbiddenHost } from '@/components/layout/ForbiddenHost';
import { attachSession } from '@/lib/session';
import { UNKNOWN_VALUE } from '@/api/connectors';

const { connectorService, apiClient, permission } = vi.hoisted(() => ({
  connectorService: {
    getConnectorRegistry: vi.fn(),
    getInstalledConnectors: vi.fn(),
  },
  apiClient: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
  permission: { write: true },
}));
vi.mock('@/lib/api-client', () => ({ apiClient }));
// Level-aware, like the real hook: every role holds `read`; `permission.write` switches the write level (and above).
vi.mock('@/hooks/usePermission', () => ({ usePermission: (level: string) => level === 'read' || permission.write }));

vi.mock('@/services/connector.service', () => ({
  default: connectorService,
  __esModule: true,
}));

import ConnectorCatalog from './ConnectorCatalog';

const REGISTRY_ITEM = {
  connectorType: 'c10fc-servicenow',
  category: 'CONNECTOR',
  name: 'ServiceNow',
  description: 'Bi-directional ServiceNow CMDB sync',
  verified: true,
  latestVersion: '2.0.0',
  versions: [
    { version: '2.0.0', releasedAt: '2026-08-01T00:00:00Z', downloadUrl: 'x', checksum: 'x', sizeBytes: 1, breakingChanges: false, changelog: '' },
  ],
  author: 'Happy Technologies',
  homepage: '',
  repository: '',
  license: 'proprietary',
  downloads: 100,
  rating: 4.5,
  tags: ['itsm'],
  metadata: {},
};

const config = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, name: `Deployed ${id}`, connector_type: 'servicenow', enabled: true,
  schedule_enabled: false, created_at: '2026-10-09T00:00:00Z', updated_at: '2026-10-10T12:00:00Z', ...overrides,
});

const template = (connectorType: string, name: string) => ({
  connector_type: connectorType, name, category: 'connector',
  configuration_schema: { properties: {
    instance_url: { type: 'string', title: 'Instance URL', required: true },
    password: { type: 'string', format: 'password', title: 'Password', required: true },
  } },
});

/** What the REST API answers: the deployed configurations and the installed connectors. */
const server: { configs: () => Promise<unknown>; installed: () => Promise<unknown> } = {
  configs: async () => ({ data: [] }),
  installed: async () => ({ data: [] }),
};
const answer = (rows: unknown[]) => async () => ({ success: true, data: rows });

beforeEach(() => {
  permission.write = true;
  server.configs = answer([]);
  server.installed = answer([]);
  apiClient.get.mockReset();
  apiClient.post.mockReset();
  apiClient.delete.mockReset();
  apiClient.get.mockImplementation(async (path: string) => {
    if (path === '/connector-configs') return server.configs();
    if (path === '/connectors/installed') return server.installed();
    if (path.startsWith('/connectors/installed/')) {
      return { data: { metadata: { resources: [{ id: 'incident', name: 'Incidents', ci_type: 'service' }] } } };
    }
    throw new Error(`Unexpected test endpoint ${path}`);
  });
  apiClient.post.mockResolvedValue({ success: true, data: { ...config('new'), status: 'queued' } });
  apiClient.delete.mockResolvedValue({ success: true });
});

const WRITE_CONTROL = /\b(install|update|uninstall|deploy|delete|run)\b/i;
/** Names of the buttons that would write, "Latest Release" and the like excluded by the word boundaries. */
const writeControls = () => screen.queryAllByRole('button')
  .map((b) => b.getAttribute('aria-label') || b.textContent || '')
  .filter((name) => WRITE_CONTROL.test(name));

function renderCatalog() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <MemoryRouter initialEntries={['/connectors/catalog']}>
      <QueryClientProvider client={queryClient}>
        <ConnectorCatalog />
      </QueryClientProvider>
    </MemoryRouter>
  );
}

describe('ConnectorCatalog page (F-015)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    connectorService.getConnectorRegistry.mockResolvedValue([REGISTRY_ITEM]);
    connectorService.getInstalledConnectors.mockResolvedValue([]);
  });

  it('search filters the connector list by name', async () => {
    const user = userEvent.setup();
    renderCatalog();
    await screen.findByText('ServiceNow');

    const search = screen.getByPlaceholderText(/Search connectors/i);
    await user.type(search, 'nonexistent-xyz');

    await waitFor(() => {
      expect(screen.queryByText('ServiceNow')).not.toBeInTheDocument();
    });
  });

  it('shows deployment-only availability without exposing application install controls', async () => {
    const user = userEvent.setup();
    server.installed = answer([template('c10fc-servicenow', 'ServiceNow CMDB')]);
    server.configs = answer([config('a')]);
    renderCatalog();
    // The deployed row also writes "ServiceNow" (its type), so the card is found by its trigger.
    await screen.findByRole('button', { name: 'ServiceNow' });
    // A writer with every write control on screen still has none for connector code.
    await screen.findByRole('button', { name: 'Deploy Connector' });
    await screen.findByText('Deployed a');
    expect(screen.getByText('Available for deployment')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(install|update|uninstall)/i })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'ServiceNow' }));
    expect(screen.getByText(/Install and update connector code through deployment packaging/i))
      .toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(install|update|uninstall)/i })).not.toBeInTheDocument();
  });
});

// HAP-1922 S8j: read states, honest figures, and the DS controls.
describe('ConnectorCatalog read states and controls', () => {
  const ZETA = { ...REGISTRY_ITEM, connectorType: 'zeta', name: 'Zeta', description: 'Zeta sync', downloads: 500, rating: 3, verified: false, tags: ['cloud'] };
  const ALPHA = { ...REGISTRY_ITEM, connectorType: 'alpha', name: 'Alpha', description: 'Alpha sync', downloads: 100, rating: 5, verified: true };
  const INSTALLED_ALPHA = { connectorType: 'alpha', installedVersion: '1.0.0' };

  const tile = (label: string) => {
    const labelEl = screen.getAllByText(label).find((el) => el.parentElement?.querySelector('[data-metric-value]'));
    return within(labelEl!.parentElement as HTMLElement);
  };
  const order = () => screen.getAllByRole('button', { name: /^(Zeta|Alpha)$/ }).map((b) => b.textContent);

  function renderWithShell() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    return render(
      <MemoryRouter initialEntries={['/connectors/catalog']}>
        <QueryClientProvider client={queryClient}>
          <ForbiddenHost />
          <ConnectorCatalog />
        </QueryClientProvider>
      </MemoryRouter>
    );
  }

  /** The real session client (its 403 interceptor reports to ForbiddenHost) answering with a refusal. */
  function refuseReads() {
    const client = axios.create({
      adapter: async (cfg: InternalAxiosRequestConfig) => {
        const response = {
          data: { _error: 'Forbidden', _message: "Permission 'read' required" },
          status: 403, statusText: '', headers: {}, config: cfg, request: {},
        };
        throw new AxiosError('Request failed with status code 403', 'ERR_BAD_REQUEST', cfg, {}, response);
      },
    });
    attachSession(client);
    connectorService.getConnectorRegistry.mockImplementation(() => client.get('/connectors/registry'));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    connectorService.getConnectorRegistry.mockResolvedValue([ZETA, ALPHA]);
    connectorService.getInstalledConnectors.mockResolvedValue([INSTALLED_ALPHA]);
  });

  it('counts the registry in its figures: available, installed, updates and verified', async () => {
    renderWithShell();
    await screen.findByText('Zeta');

    expect(tile('Available').getByText('2')).toBeVisible();
    expect(tile('Installed').getByText('1')).toBeVisible();
    expect(tile('Updates Available').getByText('1')).toBeVisible();
    expect(tile('Verified').getByText('1')).toBeVisible();
    expect(screen.getByText('Showing 2 connectors')).toBeVisible();
    expect(screen.getByText('Installed (v1.0.0)')).toBeVisible();
  });

  it('shows a loading state, not an empty or error one, while the registry is in flight', async () => {
    connectorService.getConnectorRegistry.mockReturnValue(new Promise(() => undefined));
    renderWithShell();

    expect(await screen.findByText('Loading connector catalog…')).toBeVisible();
    expect(screen.queryByText('No connectors found')).not.toBeInTheDocument();
    expect(screen.queryByText('Could not load connector catalog')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Connector Catalog' })).toBeVisible();
  });

  it('says so when the registry is empty', async () => {
    connectorService.getConnectorRegistry.mockResolvedValue([]);
    renderWithShell();

    expect(await screen.findByText('No connectors found')).toBeVisible();
    expect(screen.getByText('Showing 0 connectors')).toBeVisible();
  });

  it('shows a visible, retryable error for a failed registry read, with unavailable figures, never zeros', async () => {
    const user = userEvent.setup();
    connectorService.getConnectorRegistry.mockRejectedValue(new Error('registry exploded'));
    renderWithShell();

    expect(await screen.findByText('Could not load connector catalog')).toBeVisible();
    expect(screen.getByText('registry exploded')).toBeVisible();
    expect(tile('Available').getByText(UNKNOWN_VALUE)).toBeVisible();
    expect(tile('Updates Available').getByText(UNKNOWN_VALUE)).toBeVisible();
    expect(tile('Verified').getByText(UNKNOWN_VALUE)).toBeVisible();

    connectorService.getConnectorRegistry.mockResolvedValue([ZETA, ALPHA]);
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('Zeta')).toBeVisible();
    expect(screen.queryByText('Could not load connector catalog')).not.toBeInTheDocument();
  });

  it('shows its own not-permitted state on a 403 while the shell banner shows the server reason, with no retry', async () => {
    refuseReads();
    renderWithShell();

    expect(await screen.findByText('No access to connector catalog')).toBeVisible();
    expect(await screen.findByRole('alert')).toHaveTextContent("Access denied. Permission 'read' required");
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(screen.queryByText('Loading connector catalog…')).not.toBeInTheDocument();
  });

  it('shows Installed and Updates as unavailable, not zero, when only the installed read fails', async () => {
    connectorService.getInstalledConnectors.mockRejectedValue(new Error('installed exploded'));
    renderWithShell();
    await screen.findByText('Zeta');

    await waitFor(() => expect(tile('Installed').getByText(UNKNOWN_VALUE)).toBeVisible());
    expect(tile('Updates Available').getByText(UNKNOWN_VALUE)).toBeVisible();
    expect(tile('Available').getByText('2')).toBeVisible();
    expect(screen.getAllByText('Available for deployment')).toHaveLength(2);
  });

  it('re-sorts the list from the sort control', async () => {
    const user = userEvent.setup();
    renderWithShell();
    await screen.findByText('Zeta');
    expect(order()).toEqual(['Zeta', 'Alpha']);

    await user.click(screen.getByRole('combobox', { name: 'Sort connectors' }));
    await user.click(screen.getByRole('option', { name: 'Name (A-Z)' }));

    expect(order()).toEqual(['Alpha', 'Zeta']);
  });

  it('queries the registry with the chosen filters, shows them as removable chips, and Clear All resets them', async () => {
    const user = userEvent.setup();
    renderWithShell();
    await screen.findByText('Zeta');
    expect(connectorService.getConnectorRegistry).toHaveBeenLastCalledWith({ tags: undefined, verifiedOnly: undefined });

    await user.click(screen.getByRole('button', { name: /Filters/ }));
    await user.click(screen.getByRole('checkbox', { name: 'Verified Only' }));

    await waitFor(() => expect(connectorService.getConnectorRegistry).toHaveBeenLastCalledWith({ tags: undefined, verifiedOnly: true }));
    expect(screen.getByRole('button', { name: 'Remove Verified Only filter' })).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Clear All' }));

    await waitFor(() => expect(connectorService.getConnectorRegistry).toHaveBeenLastCalledWith({ tags: undefined, verifiedOnly: undefined }));
    expect(screen.queryByRole('button', { name: 'Remove Verified Only filter' })).not.toBeInTheDocument();
  });

  it('opens a connector detail, closes it on Escape and returns focus to the control that opened it', async () => {
    const user = userEvent.setup();
    renderWithShell();
    const trigger = await screen.findByRole('button', { name: 'Zeta' });

    await user.click(trigger);
    expect(await screen.findByRole('dialog', { name: 'Zeta' })).toBeVisible();

    await user.keyboard('{Escape}');

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('offers a viewer no write control: the catalog, its details and the deployed list only', async () => {
    const user = userEvent.setup();
    permission.write = false;
    server.installed = answer([template('alpha', 'Alpha CMDB'), template('zeta', 'Zeta CMDB')]);
    server.configs = answer([config('a'), config('b', { enabled: false })]);
    renderWithShell();
    await screen.findByText('Zeta');
    await screen.findByText('Deployed a');
    expect(screen.getByText('Deployed b')).toBeVisible();
    await waitFor(() => expect(apiClient.get).toHaveBeenCalledWith('/connectors/installed'));

    expect(writeControls()).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Deploy Connector' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Run Now' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete Deployed a' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Zeta' }));
    expect(await screen.findByRole('dialog', { name: 'Zeta' })).toBeVisible();
    expect(writeControls()).toEqual([]);
  });
});

// HAP-4306: deploy, run and delete on the catalog page (moved from the removed ConnectorMarketplace).
function renderActions() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <MemoryRouter initialEntries={['/connectors/catalog']}>
      <QueryClientProvider client={queryClient}>
        <ForbiddenHost />
        <ConnectorCatalog />
        <Toaster />
      </QueryClientProvider>
    </MemoryRouter>
  );
}

describe('ConnectorCatalog connector actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    connectorService.getConnectorRegistry.mockResolvedValue([REGISTRY_ITEM]);
    connectorService.getInstalledConnectors.mockResolvedValue([]);
    server.installed = answer([template('c10fc-servicenow', 'ServiceNow CMDB')]);
  });

  /** Fills the wizard's three steps and presses its final Deploy Connector button. */
  async function finishWizard(user: ReturnType<typeof userEvent.setup>) {
    const wizard = await screen.findByRole('dialog', { name: 'Configure ServiceNow CMDB' });
    await user.type(within(wizard).getByLabelText('Connector Name *'), 'My ServiceNow');
    await user.click(within(wizard).getByRole('button', { name: 'Next' }));
    await user.type(within(wizard).getByLabelText('Instance URL *'), 'https://tenant.example.invalid');
    await user.type(within(wizard).getByLabelText('Password *'), 'test-password-1');
    await user.click(within(wizard).getByRole('button', { name: 'Next' }));
    await within(wizard).findByText('Incidents');
    await user.click(within(wizard).getByRole('button', { name: 'Deploy Connector' }));
  }

  it('deploys an installed connector from its card, posting the wizard values', async () => {
    const user = userEvent.setup();
    renderActions();

    await user.click(await screen.findByRole('button', { name: 'Deploy Connector' }));
    // The card's own click (open the detail) does not fire.
    expect(screen.queryByRole('dialog', { name: 'ServiceNow' })).toBeNull();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    await finishWizard(user);

    await waitFor(() => expect(apiClient.post).toHaveBeenCalledTimes(1));
    expect(apiClient.post).toHaveBeenCalledWith('/connector-configs', {
      name: 'My ServiceNow',
      connector_type: 'c10fc-servicenow',
      enabled: true,
      schedule: '0 9 * * *',
      schedule_enabled: false,
      connection: { instance_url: 'https://tenant.example.invalid', password: 'test-password-1' },
      enabled_resources: ['incident'],
      resource_configs: { incident: [] },
    });
    expect(await screen.findByText('ServiceNow CMDB connector deployed!')).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    // The deployed list is read again.
    await waitFor(() =>
      expect(apiClient.get.mock.calls.filter(([path]) => path === '/connector-configs').length).toBeGreaterThan(1));
  });

  it('keeps the wizard open and says so when the deploy is rejected', async () => {
    const user = userEvent.setup();
    apiClient.post.mockRejectedValue(new Error('rejected'));
    renderActions();

    await user.click(await screen.findByRole('button', { name: 'Deploy Connector' }));
    await finishWizard(user);

    expect(await screen.findByText('Failed to deploy connector')).toBeVisible();
    expect(screen.getByRole('dialog', { name: 'Configure ServiceNow CMDB' })).toBeVisible();
  });

  it('offers Deploy only on the card whose type is installed', async () => {
    const user = userEvent.setup();
    connectorService.getConnectorRegistry.mockResolvedValue([
      REGISTRY_ITEM,
      { ...REGISTRY_ITEM, connectorType: 'zeta', name: 'Zeta' },
    ]);
    server.installed = answer([template('zeta', 'Zeta CMDB')]);
    renderActions();

    const deploy = await screen.findByRole('button', { name: 'Deploy Connector' });
    expect(screen.getByRole('button', { name: 'ServiceNow' })).toBeVisible();
    await user.click(deploy);

    expect(await screen.findByRole('dialog', { name: 'Configure Zeta CMDB' })).toBeVisible();
  });

  it('offers no Deploy when the installed list cannot be read, and keeps the catalog', async () => {
    server.installed = async () => { throw new Error('installed exploded'); };
    renderActions();

    expect(await screen.findByRole('button', { name: 'ServiceNow' })).toBeVisible();
    await waitFor(() => expect(apiClient.get).toHaveBeenCalledWith('/connectors/installed'));
    await screen.findByText('No connectors deployed yet');
    expect(screen.queryByRole('button', { name: 'Deploy Connector' })).toBeNull();
    expect(screen.queryByText('Could not load connector catalog')).toBeNull();
  });

  it('withdraws Deploy when a later read of the installed list fails', async () => {
    const user = userEvent.setup();
    server.configs = answer([config('a')]);
    renderActions();
    await screen.findByRole('button', { name: 'Deploy Connector' });

    // A run invalidates the connector reads, the installed list among them.
    server.installed = async () => { throw new Error('installed exploded'); };
    await user.click(await screen.findByRole('button', { name: 'Run Now' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Deploy Connector' })).toBeNull());
    expect(screen.getByRole('button', { name: 'ServiceNow' })).toBeVisible();
  });

  it('runs the connector configuration of the chosen row, once while the request is open', async () => {
    const user = userEvent.setup();
    server.configs = answer([config('a'), config('b')]);
    apiClient.post.mockReturnValue(new Promise(() => undefined));
    renderActions();
    await screen.findByText('Deployed b');

    const run = within(screen.getByRole('row', { name: /Deployed b/ })).getByRole('button', { name: 'Run Now' });
    await user.click(run);
    await waitFor(() => expect(run).toBeDisabled());
    await user.click(run);

    expect(apiClient.post).toHaveBeenCalledTimes(1);
    expect(apiClient.post).toHaveBeenCalledWith('/connector-configs/b/run');
  });

  it('says why a run was refused', async () => {
    const user = userEvent.setup();
    server.configs = answer([config('a')]);
    apiClient.post.mockRejectedValue({
      response: { status: 409, data: { error: 'Connector credential reference unavailable' } },
    });
    renderActions();

    await user.click(await screen.findByRole('button', { name: 'Run Now' }));

    expect(await screen.findByText('Connector credential reference unavailable')).toBeVisible();
  });

  it('deletes only after the user confirms, then reads the list again', async () => {
    const user = userEvent.setup();
    server.configs = answer([config('a'), config('b')]);
    renderActions();

    await user.click(await screen.findByRole('button', { name: 'Delete Deployed b' }));
    const first = await screen.findByRole('dialog', { name: 'Delete Connector' });
    expect(first).toHaveTextContent('Are you sure you want to delete "Deployed b"?');
    expect(apiClient.delete).not.toHaveBeenCalled();
    await user.click(within(first).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(apiClient.delete).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Delete Deployed b' }));
    server.configs = answer([config('a')]);
    await user.click(within(await screen.findByRole('dialog', { name: 'Delete Connector' }))
      .getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(screen.queryByText('Deployed b')).toBeNull());
    expect(apiClient.delete).toHaveBeenCalledTimes(1);
    expect(apiClient.delete).toHaveBeenCalledWith('/connector-configs/b');
    expect(screen.getByText('Deployed a')).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the confirmation open and says so when the delete fails', async () => {
    const user = userEvent.setup();
    server.configs = answer([config('a')]);
    apiClient.delete.mockRejectedValue(new Error('rejected'));
    renderActions();

    await user.click(await screen.findByRole('button', { name: 'Delete Deployed a' }));
    await user.click(within(await screen.findByRole('dialog', { name: 'Delete Connector' }))
      .getByRole('button', { name: 'Delete' }));

    expect(await screen.findByText('Failed to delete connector')).toBeVisible();
    expect(screen.getByRole('dialog', { name: 'Delete Connector' })).toBeVisible();
    expect(screen.getByText('Deployed a')).toBeVisible();
  });
});

describe('ConnectorCatalog deployed connectors list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    connectorService.getConnectorRegistry.mockResolvedValue([REGISTRY_ITEM]);
    connectorService.getInstalledConnectors.mockResolvedValue([]);
  });

  it('shows each connector with its name, type, status and last update', async () => {
    server.configs = answer([config('a'), config('b', { enabled: false, connector_type: 'bmc_remedy' })]);
    renderActions();
    await screen.findByText('Deployed a');

    const updated = new Date('2026-10-10T12:00:00Z').toLocaleString();
    const first = within(screen.getByRole('row', { name: /Deployed a/ }));
    const second = within(screen.getByRole('row', { name: /Deployed b/ }));
    expect(first.getByText('ServiceNow')).toBeVisible();
    expect(second.getByText('BMC Remedy')).toBeVisible();
    expect(first.getByText(updated)).toBeVisible();
    expect(screen.getByRole('columnheader', { name: 'Updated' })).toBeVisible();
    expect(first.getByText('Active').className).not.toBe(second.getByText('Inactive').className);
    expect(apiClient.get).toHaveBeenCalledWith('/connector-configs', { params: { limit: 1000 } });
  });

  it('shows a busy state, not an empty or error one, while the read is in flight', async () => {
    server.configs = () => new Promise(() => undefined);
    renderActions();

    expect(await screen.findByText('Loading deployed connectors…')).toBeVisible();
    expect(screen.queryByText('No connectors deployed yet')).toBeNull();
    expect(screen.queryByText('Could not load deployed connectors')).toBeNull();
  });

  it('says so when nothing is deployed', async () => {
    renderActions();

    expect(await screen.findByText('No connectors deployed yet')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Run Now' })).toBeNull();
  });

  it('shows a retryable error for a failed read and keeps the catalog', async () => {
    const user = userEvent.setup();
    server.configs = async () => { throw new Error('upstream exploded'); };
    renderActions();

    expect(await screen.findByText('Could not load deployed connectors')).toBeVisible();
    expect(screen.getByText('upstream exploded')).toBeVisible();
    expect(screen.getByRole('button', { name: 'ServiceNow' })).toBeVisible();
    expect(screen.queryByText('No connectors deployed yet')).toBeNull();

    server.configs = answer([config('a')]);
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('Deployed a')).toBeVisible();
    expect(screen.queryByText('Could not load deployed connectors')).toBeNull();
  });

  it('shows a refused read as not permitted, with the server reason and no retry', async () => {
    const client = axios.create({
      adapter: async (cfg: InternalAxiosRequestConfig) => {
        const response = {
          data: { _error: 'Forbidden', _message: "Permission 'read' required" },
          status: 403, statusText: '', headers: {}, config: cfg, request: {},
        };
        throw new AxiosError('Request failed with status code 403', 'ERR_BAD_REQUEST', cfg, {}, response);
      },
    });
    attachSession(client);
    server.configs = () => client.get('/connector-configs');
    renderActions();

    expect(await screen.findByText('No access to deployed connectors')).toBeVisible();
    expect(await screen.findByRole('alert')).toHaveTextContent("Access denied. Permission 'read' required");
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});
