// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ConnectorConfigDetail from './ConnectorConfigDetail';

const auth = vi.hoisted(() => ({ role: 'admin' }));
vi.mock('@contexts/AuthContext', () => ({ useAuth: () => ({ user: { role: auth.role } }) }));

const showToast = vi.hoisted(() => vi.fn());
vi.mock('@/contexts/ToastContext', () => ({ useToast: () => ({ showToast }) }));

const svc = vi.hoisted(() => ({
  getConnectorConfiguration: vi.fn(),
  runConnector: vi.fn(),
  enableConnectorConfiguration: vi.fn(),
  disableConnectorConfiguration: vi.fn(),
  deleteConnectorConfiguration: vi.fn(),
}));
vi.mock('@/services/connector.service', () => ({ connectorService: svc }));

// The resources are read and saved over REST by the real connectorsApi; only the HTTP client is played.
const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ apiClient: api }));

vi.mock('recharts', async () => {
  const actual = await vi.importActual<typeof import('recharts')>('recharts');
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: React.ReactElement }) => (
      <div style={{ width: 600, height: 300 }}>{children}</div>
    ),
  };
});

const run = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  configId: 'cfg-1',
  connectorType: 'aws',
  configName: 'Prod AWS',
  resourceId: 'ec2-instances',
  startedAt: '2026-11-01T10:00:00Z',
  status: 'COMPLETED',
  recordsExtracted: 42,
  recordsTransformed: 42,
  recordsLoaded: 40,
  recordsFailed: 2,
  durationMs: 2500,
  triggeredBy: 'manual',
  ...over,
});

const makeConfig = (over: Record<string, unknown> = {}) => ({
  id: 'cfg-1',
  name: 'Prod AWS',
  description: 'Production account',
  connectorType: 'aws',
  enabled: true,
  schedule: '0 * * * *',
  scheduleEnabled: true,
  enabledResources: ['ec2-instances'],
  maxRetries: 3,
  retryDelaySeconds: 30,
  continueOnError: true,
  notificationOnSuccess: false,
  notificationOnFailure: true,
  createdAt: '2026-10-01T00:00:00Z',
  updatedAt: '2026-10-02T00:00:00Z',
  connector: {
    id: 'c',
    connectorType: 'aws',
    name: 'Amazon Web Services',
    installedVersion: '2.1.0',
    resources: [
      { id: 'ec2-instances', name: 'EC2 Instances', ciType: 'virtual-machine', operations: ['read'], enabledByDefault: true },
    ],
  },
  runs: [run()],
  metrics: { totalRuns: 10, successfulRuns: 9, failedRuns: 1, successRate: 90, avgDurationMs: 1, totalRecordsProcessed: 1, resourceMetrics: [] },
  ...over,
});

const RESOURCES_PATH = '/connector-configs/cfg-1/resources';

/** What GET .../resources lists: a full descriptor, one with no `operations`, and a bare id. */
const AVAILABLE = [
  {
    id: 'ec2-instances', name: 'EC2 Instances', description: 'Virtual machines', ci_type: 'virtual-machine',
    operations: ['extract'], enabled_by_default: true,
  },
  { id: 's3-buckets', name: 'S3 Buckets' },
  'iam-roles',
];
let enabledOnServer: string[];
let availableOnServer: unknown[];
const resourcesReply = () => ({
  success: true,
  data: { available_resources: availableOnServer, enabled_resources: [...enabledOnServer] },
});
const httpError = (status: number, data: Record<string, unknown>) =>
  Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });

const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 5 * 60 * 1000 } } });

function Where() {
  const location = useLocation();
  return <div data-testid="where">{location.pathname + location.search}</div>;
}

const renderPage = (queryClient: QueryClient = newClient()) =>
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/connectors/cfg-1']}>
        <Routes>
          <Route path="/connectors/:id" element={<ConnectorConfigDetail />} />
          <Route path="/connectors" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );

beforeEach(() => {
  auth.role = 'admin';
  Object.values(svc).forEach((f) => f.mockReset());
  showToast.mockReset();
  svc.getConnectorConfiguration.mockResolvedValue(makeConfig());
  svc.runConnector.mockResolvedValue({});
  svc.enableConnectorConfiguration.mockResolvedValue({});
  svc.disableConnectorConfiguration.mockResolvedValue({});
  svc.deleteConnectorConfiguration.mockResolvedValue({ success: true });
  enabledOnServer = ['ec2-instances'];
  availableOnServer = AVAILABLE;
  api.get.mockReset();
  api.put.mockReset();
  api.get.mockImplementation(async (url: string) => {
    if (url === RESOURCES_PATH) return resourcesReply();
    throw new Error(`Unexpected read ${url}`);
  });
  api.put.mockImplementation(async (url: string, body: { enabled_resources: string[] }) => {
    if (url !== RESOURCES_PATH) throw new Error(`Unexpected write ${url}`);
    enabledOnServer = body.enabled_resources;
    return { success: true };
  });
});
afterEach(() => cleanup());

const loaded = () => screen.findByRole('heading', { level: 1, name: 'Prod AWS' });

describe('ConnectorConfigDetail states', () => {
  it('shows the loading state, not the data, while the read is pending', async () => {
    svc.getConnectorConfiguration.mockReturnValue(new Promise(() => {}));
    renderPage();
    expect(await screen.findByText('Loading connector configuration…')).toBeInTheDocument();
    expect(screen.queryByText('Prod AWS')).not.toBeInTheDocument();
  });

  it('renders the name, tabs and status cards', async () => {
    renderPage();
    await loaded();
    for (const name of ['Overview', 'Resources', 'Run History', 'Metrics']) {
      expect(screen.getByRole('tab', { name })).toBeInTheDocument();
    }
    expect(screen.getByText('Production account')).toBeInTheDocument();
    expect(within(screen.getAllByText('Status')[0].parentElement as HTMLElement).getByText('Enabled')).toBeInTheDocument();
    expect(screen.getByText('0 * * * *')).toBeInTheDocument();
    expect(screen.getByText('90%')).toBeInTheDocument();
    expect(screen.getByText('9 of 10 runs')).toBeInTheDocument();
  });

  it('a failed read shows the error with a retry that re-reads and renders the data', async () => {
    svc.getConnectorConfiguration.mockRejectedValueOnce(new Error('boom'));
    renderPage();
    expect(await screen.findByText('Could not load connector configuration')).toBeInTheDocument();
    expect(screen.getByText('boom')).toBeInTheDocument();
    expect(showToast).toHaveBeenCalledWith('Failed to load connector configuration', 'error');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await loaded();
    expect(svc.getConnectorConfiguration).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Could not load connector configuration')).not.toBeInTheDocument();
  });

  it('a refused read (Apollo network error 403) shows the server reason, no retry, no spinner, no toast', async () => {
    svc.getConnectorConfiguration.mockRejectedValueOnce(
      Object.assign(new Error('Response not successful: Received status code 403'), {
        networkError: { statusCode: 403, result: { _message: "Permission 'read' required" } },
      })
    );
    renderPage();
    expect(await screen.findByText('Not permitted')).toBeInTheDocument();
    expect(screen.getByText("Permission 'read' required")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('a FORBIDDEN GraphQL error and an axios 403 are refusals too', async () => {
    svc.getConnectorConfiguration.mockRejectedValueOnce(
      Object.assign(new Error('x'), { graphQLErrors: [{ message: 'Not allowed here', extensions: { code: 'FORBIDDEN' } }] })
    );
    renderPage();
    expect(await screen.findByText('Not allowed here')).toBeInTheDocument();
    cleanup();
    svc.getConnectorConfiguration.mockRejectedValueOnce(
      Object.assign(new Error('x'), { response: { status: 403, data: { message: 'Axios says no' } } })
    );
    renderPage();
    expect(await screen.findByText('Axios says no')).toBeInTheDocument();
  });

  it('a null result says the configuration was not found, with a Back button, not a spinner', async () => {
    svc.getConnectorConfiguration.mockResolvedValue(null);
    renderPage();
    expect(await screen.findByText('Connector configuration not found')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('a NOT_FOUND GraphQL error is the not-found state: no retry, no toast', async () => {
    svc.getConnectorConfiguration.mockRejectedValueOnce(
      Object.assign(new Error('Configuration not found'), {
        graphQLErrors: [{ message: 'Configuration not found', extensions: { code: 'NOT_FOUND' } }],
      })
    );
    renderPage();
    expect(await screen.findByText('Connector configuration not found')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('without metrics the success rate is a hyphen, never 0%', async () => {
    svc.getConnectorConfiguration.mockResolvedValue(makeConfig({ metrics: null }));
    renderPage();
    await loaded();
    const card = screen.getByText('Success Rate').parentElement as HTMLElement;
    expect(within(card).getByText('-')).toBeInTheDocument();
    expect(screen.queryByText('0%')).not.toBeInTheDocument();
    expect(screen.queryByText(/of \d+ runs/)).not.toBeInTheDocument();
  });
});

describe('ConnectorConfigDetail write controls by role', () => {
  it('a viewer sees neither Run Now nor the actions menu', async () => {
    auth.role = 'viewer';
    renderPage();
    await loaded();
    expect(screen.queryByRole('button', { name: /run now/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /more actions/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument();
  });

  it.each(['operator', 'admin'])('an %s sees Run Now and the actions menu', async (role) => {
    auth.role = role;
    renderPage();
    await loaded();
    expect(screen.getByRole('button', { name: 'Run Now' })).toBeEnabled();
    expect(screen.getByRole('button', { name: /more actions/i })).toBeInTheDocument();
  });

  it('Run Now is disabled while the configuration is disabled', async () => {
    svc.getConnectorConfiguration.mockResolvedValue(makeConfig({ enabled: false }));
    renderPage();
    await loaded();
    expect(screen.getByRole('button', { name: 'Run Now' })).toBeDisabled();
  });
});

describe('ConnectorConfigDetail actions', () => {
  it('Run Now runs the connector and reloads the configuration', async () => {
    renderPage();
    await loaded();
    await userEvent.click(screen.getByRole('button', { name: 'Run Now' }));
    await waitFor(() => expect(svc.runConnector).toHaveBeenCalledWith('cfg-1'));
    await waitFor(() => expect(svc.getConnectorConfiguration).toHaveBeenCalledTimes(2));
    expect(showToast).toHaveBeenCalledWith('Prod AWS is now running', 'success');
    await loaded();
  });

  it('a failed reload after Run Now keeps the page on screen and says the refresh failed', async () => {
    renderPage();
    await loaded();
    svc.getConnectorConfiguration.mockRejectedValueOnce(new Error('boom'));
    await userEvent.click(screen.getByRole('button', { name: 'Run Now' }));

    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Failed to refresh connector configuration', 'error'));
    expect(screen.getByRole('heading', { level: 1, name: 'Prod AWS' })).toBeInTheDocument();
    expect(screen.queryByText('Could not load connector configuration')).not.toBeInTheDocument();
  });

  it('a failed reload after Disable keeps the page on screen', async () => {
    renderPage();
    await loaded();
    svc.getConnectorConfiguration.mockRejectedValueOnce(new Error('boom'));
    await userEvent.click(screen.getByRole('button', { name: /more actions/i }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Disable' }));

    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Failed to refresh connector configuration', 'error'));
    expect(screen.getByRole('heading', { level: 1, name: 'Prod AWS' })).toBeInTheDocument();
    expect(screen.queryByText('Could not load connector configuration')).not.toBeInTheDocument();
  });

  it('the menu disables an enabled configuration', async () => {
    renderPage();
    await loaded();
    await userEvent.click(screen.getByRole('button', { name: /more actions/i }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Disable' }));
    await waitFor(() => expect(svc.disableConnectorConfiguration).toHaveBeenCalledWith('cfg-1'));
    expect(svc.enableConnectorConfiguration).not.toHaveBeenCalled();
  });

  it('the menu enables a disabled configuration', async () => {
    svc.getConnectorConfiguration.mockResolvedValue(makeConfig({ enabled: false }));
    renderPage();
    await loaded();
    await userEvent.click(screen.getByRole('button', { name: /more actions/i }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Enable' }));
    await waitFor(() => expect(svc.enableConnectorConfiguration).toHaveBeenCalledWith('cfg-1'));
    expect(svc.disableConnectorConfiguration).not.toHaveBeenCalled();
  });

  it('offers no "Edit Configuration" item: there is no edit screen', async () => {
    renderPage();
    await loaded();
    await userEvent.click(screen.getByRole('button', { name: /more actions/i }));
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent?.trim())).toEqual(['Disable', 'Delete']);
  });

  it('Delete asks to confirm, then deletes and leaves for the definitions tab', async () => {
    const queryClient = newClient();
    queryClient.setQueryData(['connectors'], []);
    renderPage(queryClient);
    await loaded();
    await userEvent.click(screen.getByRole('button', { name: /more actions/i }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Delete Configuration')).toBeInTheDocument();
    expect(svc.deleteConnectorConfiguration).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(svc.deleteConnectorConfiguration).toHaveBeenCalledWith('cfg-1'));
    expect(await screen.findByTestId('where')).toHaveTextContent('/connectors?tab=definitions');
    expect(queryClient.getQueryState(['connectors'])?.isInvalidated).toBe(true);
  });

  it('Delete does not read the deleted configuration again', async () => {
    renderPage();
    await loaded();
    await userEvent.click(screen.getByRole('tab', { name: 'Resources' }));
    await screen.findByRole('checkbox', { name: 'EC2 Instances' });
    await userEvent.click(screen.getByRole('button', { name: /more actions/i }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await screen.findByTestId('where');
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Disable', true],
    ['Enable', false],
  ])('%s marks the cached connector list stale', async (item, enabled) => {
    svc.getConnectorConfiguration.mockResolvedValue(makeConfig({ enabled }));
    const queryClient = newClient();
    queryClient.setQueryData(['connectors'], []);
    renderPage(queryClient);
    await loaded();
    await userEvent.click(screen.getByRole('button', { name: /more actions/i }));
    await userEvent.click(await screen.findByRole('menuitem', { name: item }));
    await waitFor(() => expect(queryClient.getQueryState(['connectors'])?.isInvalidated).toBe(true));
  });

  it.each([
    ['Run Now', 'runConnector', 'Failed to run connector'],
    ['Disable', 'disableConnectorConfiguration', 'Failed to update configuration'],
    ['Enable', 'enableConnectorConfiguration', 'Failed to update configuration'],
    ['Delete', 'deleteConnectorConfiguration', 'Failed to delete configuration'],
  ] as const)('a refused %s shows a failure toast and no success toast', async (action, method, message) => {
    svc.getConnectorConfiguration.mockResolvedValue(makeConfig({ enabled: action !== 'Enable' }));
    svc[method].mockRejectedValue(
      Object.assign(new Error('x'), { graphQLErrors: [{ message: 'Refused', extensions: { code: 'FORBIDDEN' } }] })
    );
    renderPage();
    await loaded();
    if (action === 'Run Now') {
      await userEvent.click(screen.getByRole('button', { name: 'Run Now' }));
    } else {
      await userEvent.click(screen.getByRole('button', { name: /more actions/i }));
      await userEvent.click(await screen.findByRole('menuitem', { name: action }));
      if (action === 'Delete') {
        await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));
      }
    }
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(message, 'error'));
    expect(showToast.mock.calls.filter(([, type]) => type === 'success')).toEqual([]);
    expect(screen.queryByTestId('where')).not.toBeInTheDocument();
  });

  it('cancelling the delete dialog deletes nothing', async () => {
    renderPage();
    await loaded();
    await userEvent.click(screen.getByRole('button', { name: /more actions/i }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(svc.deleteConnectorConfiguration).not.toHaveBeenCalled();
  });

  it('a refused delete shows the failure toast and stays on the page', async () => {
    svc.deleteConnectorConfiguration.mockResolvedValue({ success: false });
    renderPage();
    await loaded();
    await userEvent.click(screen.getByRole('button', { name: /more actions/i }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Failed to delete configuration', 'error'));
    expect(screen.queryByTestId('where')).not.toBeInTheDocument();
  });
});

describe('ConnectorConfigDetail tabs', () => {
  it('Run History says No runs yet when there are none', async () => {
    svc.getConnectorConfiguration.mockResolvedValue(makeConfig({ runs: [] }));
    renderPage();
    await loaded();
    await userEvent.click(screen.getByRole('tab', { name: 'Run History' }));
    expect(screen.getByText('No runs yet')).toBeVisible();
  });

  it('Run History lists each run with status, resource and record counts', async () => {
    svc.getConnectorConfiguration.mockResolvedValue(
      makeConfig({ runs: [run(), run({ id: 'r2', status: 'FAILED', resourceId: undefined, recordsExtracted: 7, recordsLoaded: 0, durationMs: undefined })] })
    );
    renderPage();
    await loaded();
    await userEvent.click(screen.getByRole('tab', { name: 'Run History' }));
    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(3);
    expect(within(table).getByText('FAILED')).toBeInTheDocument();
    expect(within(table).getByText('ec2-instances')).toBeInTheDocument();
    expect(within(table).getByText('42 extracted')).toBeInTheDocument();
    expect(within(table).getByText('40 loaded')).toBeInTheDocument();
    expect(within(table).getByText('All')).toBeInTheDocument();
    expect(within(table).getByText('2.5s')).toBeInTheDocument();
  });

  it('Metrics shows the trend chart and per-resource metrics', async () => {
    svc.getConnectorConfiguration.mockResolvedValue(
      makeConfig({
        metrics: {
          totalRuns: 1, successfulRuns: 1, failedRuns: 0, successRate: 100, avgDurationMs: 1, totalRecordsProcessed: 1,
          resourceMetrics: [{ resourceId: 'ec2-instances', totalRecordsExtracted: 1234, totalRecordsLoaded: 1, successRate: 98.76, avgExtractionTimeMs: 1000, avgTransformationTimeMs: 500, avgLoadTimeMs: 500 }],
        },
      })
    );
    renderPage();
    await loaded();
    await userEvent.click(screen.getByRole('tab', { name: 'Metrics' }));
    expect(screen.getByText('Performance Trends')).toBeVisible();
    expect(screen.getByText('1,234')).toBeVisible();
    expect(screen.getByText('98.8%')).toBeVisible();
    expect(screen.getByText('2.0s')).toBeVisible();
  });
});

const openResources = async () => {
  await loaded();
  await userEvent.click(screen.getByRole('tab', { name: 'Resources' }));
};
const box = (name: string) => screen.getByRole('checkbox', { name });
const findBox = (name: string) => screen.findByRole('checkbox', { name });
const saveButton = () => screen.getByRole('button', { name: 'Save' });
const successToasts = () => showToast.mock.calls.filter(([, type]) => type === 'success');

describe('ConnectorConfigDetail resource picker (write)', () => {
  it('shows the resources with the enabled ids of the server checked, and Save disabled', async () => {
    renderPage();
    await openResources();
    expect(await findBox('EC2 Instances')).toBeChecked();
    expect(box('S3 Buckets')).not.toBeChecked();
    expect(box('iam-roles')).not.toBeChecked();
    expect(screen.getByText('1 / 3 selected')).toBeInTheDocument();
    expect(screen.getByText('virtual-machine')).toBeInTheDocument();
    expect(screen.getByText('extract')).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });

  it('reads the resources only once their tab is opened', async () => {
    renderPage();
    await loaded();
    expect(api.get).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('tab', { name: 'Resources' }));
    await findBox('EC2 Instances');
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it('Save sends exactly the enabled ids, reads them back and says so', async () => {
    renderPage();
    await openResources();
    await userEvent.click(await findBox('S3 Buckets'));
    await userEvent.click(saveButton());

    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Enabled resources saved', 'success'));
    expect(api.put.mock.calls).toStrictEqual([
      [RESOURCES_PATH, { enabled_resources: ['ec2-instances', 's3-buckets'] }],
    ]);
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(box('S3 Buckets')).toBeChecked();
    expect(saveButton()).toBeDisabled();
  });

  it('after a save and a remount the saved ids are checked', async () => {
    const queryClient = newClient();
    const first = renderPage(queryClient);
    await openResources();
    await userEvent.click(await findBox('EC2 Instances'));
    await userEvent.click(box('iam-roles'));
    await userEvent.click(saveButton());
    await waitFor(() => expect(successToasts()).toHaveLength(1));
    first.unmount();

    renderPage(queryClient);
    await openResources();
    expect(await findBox('iam-roles')).toBeChecked();
    expect(box('EC2 Instances')).not.toBeChecked();
  });

  it('reads the server again on remount, even while the cached read is still fresh', async () => {
    const queryClient = newClient();
    const first = renderPage(queryClient);
    await openResources();
    await findBox('EC2 Instances');
    first.unmount();
    enabledOnServer = ['s3-buckets'];

    renderPage(queryClient);
    await openResources();
    await waitFor(() => expect(box('S3 Buckets')).toBeChecked());
    expect(box('EC2 Instances')).not.toBeChecked();
  });

  it('a selection set back to the saved one, in any order, leaves Save disabled', async () => {
    enabledOnServer = ['ec2-instances', 's3-buckets'];
    renderPage();
    await openResources();
    await userEvent.click(await findBox('EC2 Instances'));
    expect(saveButton()).toBeEnabled();
    await userEvent.click(box('EC2 Instances'));
    expect(saveButton()).toBeDisabled();
  });

  it('Save is disabled while saving, and a change made meanwhile is kept', async () => {
    let finish!: () => void;
    api.put.mockImplementation(
      (_url: string, body: { enabled_resources: string[] }) =>
        new Promise((resolve) => {
          finish = () => {
            enabledOnServer = body.enabled_resources;
            resolve({ success: true });
          };
        })
    );
    renderPage();
    await openResources();
    await userEvent.click(await findBox('S3 Buckets'));
    await userEvent.click(saveButton());
    expect(await screen.findByRole('button', { name: 'Saving...' })).toBeDisabled();
    await userEvent.click(box('iam-roles'));
    finish();

    await waitFor(() => expect(successToasts()).toHaveLength(1));
    expect(box('iam-roles')).toBeChecked();
    expect(saveButton()).toBeEnabled();
  });

  it.each([
    [500, { success: false, error: 'Failed to update enabled resources' }, 'Failed to update enabled resources'],
    [403, { _error: 'Forbidden', _message: "Permission 'write' required" }, "Permission 'write' required"],
    [400, { success: false, error: 'Bad Request', message: 'Resource config is too large' }, 'Resource config is too large'],
  ])('a save refused with %s keeps the selection and shows the server message', async (status, body, message) => {
    api.put.mockRejectedValue(httpError(status, body));
    renderPage();
    await openResources();
    await userEvent.click(await findBox('S3 Buckets'));
    await userEvent.click(saveButton());

    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(box('S3 Buckets')).toBeChecked();
    expect(saveButton()).toBeEnabled();
    expect(successToasts()).toEqual([]);
  });

  it('an empty selection says the connector uses its default resources, and saves as an empty list', async () => {
    renderPage();
    await openResources();
    const note = 'No resources selected. The connector uses its default resources.';
    await findBox('EC2 Instances');
    expect(screen.queryByText(note)).not.toBeInTheDocument();
    await userEvent.click(box('EC2 Instances'));
    expect(screen.getByText(note)).toBeInTheDocument();
    await userEvent.click(saveButton());
    await waitFor(() => expect(successToasts()).toHaveLength(1));
    expect(api.put.mock.calls).toStrictEqual([[RESOURCES_PATH, { enabled_resources: [] }]]);
  });

  it('a reload after Disable keeps the open tab and the unsaved selection', async () => {
    renderPage();
    await openResources();
    await userEvent.click(await findBox('S3 Buckets'));
    // The reload is held open, so the page is looked at while it is in flight.
    let reload!: () => void;
    svc.getConnectorConfiguration.mockReturnValue(
      new Promise((resolve) => {
        reload = () => resolve(makeConfig({ enabled: false }));
      })
    );
    await userEvent.click(screen.getByRole('button', { name: /more actions/i }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Disable' }));
    await waitFor(() => expect(svc.getConnectorConfiguration).toHaveBeenCalledTimes(2));
    expect(box('S3 Buckets')).toBeChecked();
    reload();
    // The reloaded configuration is on the page once Run Now, which a disabled configuration cannot use, turns off.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run Now' })).toBeDisabled());
    expect(box('S3 Buckets')).toBeChecked();
    expect(saveButton()).toBeEnabled();
  });
});

describe.each(['admin', 'viewer'])('ConnectorConfigDetail resource read states (%s)', (role) => {
  beforeEach(() => {
    auth.role = role;
  });

  it('shows the loading state, and no Save, while the read is pending', async () => {
    api.get.mockReturnValue(new Promise(() => {}));
    renderPage();
    await openResources();
    expect(await screen.findByText('Loading connector resources…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('shows a failed read (500) with a retry that reads again, and no Save meanwhile', async () => {
    api.get.mockRejectedValueOnce(httpError(500, { success: false, error: 'Failed to get available resources' }));
    renderPage();
    await openResources();
    expect(await screen.findByText('Could not load connector resources')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('EC2 Instances')).toBeVisible();
    expect(screen.queryByText('Could not load connector resources')).not.toBeInTheDocument();
  });

  it('shows a refused read (403) with the server reason and no retry', async () => {
    api.get.mockRejectedValue(httpError(403, { _error: 'Forbidden', _message: "Permission 'read' required" }));
    renderPage();
    await openResources();
    expect(await screen.findByText('No access to connector resources')).toBeInTheDocument();
    expect(screen.getByText("Permission 'read' required")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });
});

describe('ConnectorConfigDetail resources empty and read-only states', () => {
  it('a writer sees the empty state, and no Save, when the connector lists no resources', async () => {
    availableOnServer = [];
    enabledOnServer = [];
    renderPage();
    await openResources();
    expect(await screen.findByText('No resources available for this connector')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('a viewer sees only the enabled resources, with no checkbox and no Save', async () => {
    auth.role = 'viewer';
    enabledOnServer = ['ec2-instances', 's3-buckets', 'retired-resource'];
    renderPage();
    await openResources();
    expect(await screen.findByText('EC2 Instances')).toBeVisible();
    expect(screen.getByText('virtual-machine')).toBeVisible();
    expect(screen.getByText('extract')).toBeVisible();
    expect(screen.getByText('S3 Buckets')).toBeVisible();
    expect(screen.getByText('retired-resource')).toBeVisible();
    expect(screen.queryByText('iam-roles')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('a viewer is told the defaults are used when nothing is enabled', async () => {
    auth.role = 'viewer';
    enabledOnServer = [];
    renderPage();
    await openResources();
    expect(await screen.findByText('No resources enabled. Using connector defaults.')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });
});
