// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-4304: editing and deleting a CI from its own page, against a played server. The page, the detail component,
// the form, the hooks, the service and its session interceptors are the real ones; an axios adapter answers as the
// server does. Only who is signed in and the drift panel (not under test here) are replaced.
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { toast, Toaster } from 'sonner';

vi.mock('@contexts/AuthContext', () => ({ useAuth: () => ({ user: { role: 'operator' } }) }));
vi.mock('../components/drift/DriftTrackingPanel', () => ({ default: () => null }));

type Reply = { status: number; body?: unknown };
type Write = { method: string; url: string; body: unknown };

const world: {
  cis: Record<string, Record<string, unknown>>;
  writes: Write[];
  onWrite: ((write: Write) => Reply | Promise<Reply>) | null;
} = { cis: {}, writes: [], onWrite: null };

/** The server's happy path. Its PUT answers the stored node only: no health or normalized fields (ci.controller.ts). */
function accept({ method, url, body }: Write): Reply {
  const id = url.split('/')[2];
  if (method === 'delete') {
    delete world.cis[id];
    return { status: 204 };
  }
  world.cis[id] = { ...world.cis[id], ...(body as object) };
  const { discovered_by: _readOnly, ...stored } = world.cis[id];
  return { status: 200, body: { success: true, data: stored } };
}

function read(url: string): Reply {
  const [, , id, part] = url.split('/');
  const ci = world.cis[id];
  if (!ci) return { status: 404, body: { message: 'CI not found' } };
  if (!part) return { status: 200, body: { success: true, data: ci } };
  if (part === 'relationships') return { status: 200, body: { success: true, data: [] } };
  return {
    status: 200,
    body: { success: true, data: { ci, upstream: [], downstream: [], impact_score: 0, affected_environments: [] } },
  };
}

const { default: axios } = await import('axios');
axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
  const method = String(config.method);
  const url = String(config.url);
  let reply: Reply;
  if (method === 'get') {
    reply = read(url);
  } else {
    const write = { method, url, body: config.data ? JSON.parse(config.data as string) : undefined };
    world.writes.push(write);
    reply = await (world.onWrite ?? accept)(write);
  }
  const response = { data: reply.body, status: reply.status, statusText: '', headers: {}, config, request: {} };
  if (reply.status < 400) return response;
  throw new AxiosError(`Request failed with status code ${reply.status}`, 'ERR_BAD_REQUEST', config, {}, response);
};

const { default: CIDetailPage } = await import('./CIDetail');
const { ToastProvider } = await import('../contexts/ToastContext');
const { ciFixture } = await import('../tests/fixtures/impactEvidence');

function mount() {
  const user = userEvent.setup();
  render(
    // As main.tsx renders the app: effects run, clean up and run again.
    <StrictMode>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <MemoryRouter initialEntries={['/cis/ci-1']}>
            <Link to="/cis/ci-2">other CI</Link>
            <Routes>
              <Route path="/cis" element={<p>CI list page</p>} />
              <Route path="/cis/:ciId" element={<CIDetailPage />} />
              <Route path="/inventory" element={<p>inventory page</p>} />
            </Routes>
          </MemoryRouter>
          <Toaster />
        </ToastProvider>
      </QueryClientProvider>
    </StrictMode>
  );
  return user;
}

const title = (name: string) => screen.findByRole('heading', { level: 1, name });
const editDialog = () => screen.queryByRole('dialog', { name: 'Edit Configuration Item' });
const deleteDialog = () => screen.queryByRole('dialog', { name: 'Delete Configuration Item' });

async function openDialog(user: ReturnType<typeof userEvent.setup>, action: 'Edit' | 'Delete') {
  await title('orders-db');
  await user.click(screen.getByRole('button', { name: action }));
  return within(screen.getByRole('dialog'));
}

async function rename(user: ReturnType<typeof userEvent.setup>, to: string) {
  const dialog = await openDialog(user, 'Edit');
  await user.clear(dialog.getByLabelText(/^name/i));
  await user.type(dialog.getByLabelText(/^name/i), to);
  return dialog;
}

/** A write the server has not answered yet. */
function hold() {
  let answer: (reply: Reply) => void = () => undefined;
  world.onWrite = () => new Promise<Reply>((resolve) => (answer = resolve));
  return (reply: Reply) => answer(reply);
}

beforeEach(() => {
  world.cis = {
    'ci-1': { ...ciFixture('ci-1', 'orders-db'), discovered_by: 'nmap-scan' },
    'ci-2': { ...ciFixture('ci-2', 'payments-api') },
  };
  world.writes = [];
  world.onWrite = null;
});
afterEach(() => {
  toast.dismiss();
});

describe('CI detail page: edit', () => {
  it('edits in place: PUT carries only the changed fields and the page shows the CI read again', async () => {
    const user = mount();
    const dialog = await rename(user, 'orders-db-eu');
    await user.selectOptions(dialog.getByLabelText(/^status/i), 'maintenance');
    await user.click(dialog.getByRole('button', { name: 'Save' }));

    expect(await title('orders-db-eu')).toBeInTheDocument();
    expect(world.writes).toEqual([
      { method: 'put', url: '/cis/ci-1', body: { name: 'orders-db-eu', status: 'maintenance' } },
    ]);
    expect(await screen.findByText('Configuration item updated successfully')).toBeInTheDocument();
    expect(editDialog()).not.toBeInTheDocument();
    // The PUT response lacks this field; it is back only because the CI was read again.
    await waitFor(() => expect(screen.getByText('nmap-scan')).toBeInTheDocument());
  });

  it('closes without a request when nothing changed, including a value changed back', async () => {
    const user = mount();
    const dialog = await openDialog(user, 'Edit');
    await user.selectOptions(dialog.getByLabelText(/^status/i), 'inactive');
    await user.selectOptions(dialog.getByLabelText(/^status/i), 'active');
    await user.click(dialog.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(editDialog()).not.toBeInTheDocument());
    expect(world.writes).toEqual([]);
  });

  it('does not write an environment to a CI that has none', async () => {
    delete world.cis['ci-1'].environment;
    const user = mount();
    const dialog = await rename(user, 'orders-db-eu');
    expect(dialog.getByLabelText(/^environment/i)).toHaveDisplayValue('Not set');
    await user.click(dialog.getByRole('button', { name: 'Save' }));

    expect(await title('orders-db-eu')).toBeInTheDocument();
    expect(world.writes.map((w) => w.body)).toEqual([{ name: 'orders-db-eu' }]);
  });

  it('Cancel sends nothing and the next open starts from the stored CI', async () => {
    const user = mount();
    const dialog = await rename(user, 'typo');
    await user.click(dialog.getByRole('button', { name: /cancel/i }));
    expect(editDialog()).not.toBeInTheDocument();

    const again = await openDialog(user, 'Edit');
    expect(again.getByLabelText(/^name/i)).toHaveValue('orders-db');
    expect(world.writes).toEqual([]);
  });

  it('stays open while the save is unanswered, then shows the failure in the dialog', async () => {
    const answer = hold();
    const user = mount();
    const dialog = await rename(user, 'orders-db-eu');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    expect(await dialog.findByRole('button', { name: 'Saving...' })).toBeDisabled();

    await user.keyboard('{Escape}');
    await user.click(dialog.getByRole('button', { name: 'Close' }));
    expect(editDialog()).toBeInTheDocument();

    answer({ status: 409, body: { message: 'CI is temporarily unavailable' } });
    expect(await dialog.findByText('CI is temporarily unavailable')).toBeInTheDocument();
    expect(world.writes).toHaveLength(1);

    await user.keyboard('{Escape}');
    expect(editDialog()).not.toBeInTheDocument();
  });

  it('edits a CI that has no type, and writes none to it', async () => {
    delete world.cis['ci-1'].type;
    const user = mount();
    const dialog = await rename(user, 'orders-db-eu');
    await user.click(dialog.getByRole('button', { name: 'Save' }));

    expect(await title('orders-db-eu')).toBeInTheDocument();
    expect(world.writes.map((w) => w.body)).toEqual([{ name: 'orders-db-eu' }]);
  });

  it.each([
    [403, { _error: 'Forbidden', _message: "Permission 'write' required" }, "Permission 'write' required"],
    [500, { success: false, message: 'database is down' }, 'database is down'],
    [400, { _success: false, _error: 'Validation Error', _message: '"name" is too long' }, '"name" is too long'],
    [500, { success: false, error: 'Failed to update CI' }, 'The changes could not be saved.'],
  ])('keeps the dialog on a %i save and shows why: %o', async (status, body, reason) => {
    world.onWrite = () => ({ status, body });
    const user = mount();
    const dialog = await rename(user, 'orders-db-eu');
    await user.click(dialog.getByRole('button', { name: 'Save' }));

    expect(await dialog.findByRole('alert')).toHaveTextContent(reason);
    expect(dialog.getByLabelText(/^name/i)).toHaveValue('orders-db-eu');
    expect(screen.queryByText('Configuration item updated successfully')).not.toBeInTheDocument();
    expect(await title('orders-db')).toBeInTheDocument();
  });

  it('shows a 403 in the dialog as a refusal even when the body carries no message', async () => {
    world.onWrite = () => ({ status: 403, body: { _error: 'Forbidden' } });
    const user = mount();
    const dialog = await rename(user, 'orders-db-eu');
    await user.click(dialog.getByRole('button', { name: 'Save' }));

    expect(await dialog.findByRole('alert')).toHaveTextContent('Forbidden');
    expect(dialog.getByLabelText(/^name/i)).toHaveValue('orders-db-eu');
  });

  it('saves on a second try, and a reopened dialog has no old failure', async () => {
    world.onWrite = () => ({ status: 500, body: { message: 'database is down' } });
    const user = mount();
    const dialog = await rename(user, 'orders-db-eu');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await dialog.findByText('database is down');

    await user.click(dialog.getByRole('button', { name: /cancel/i }));
    const again = await rename(user, 'orders-db-us');
    expect(again.queryByText('database is down')).not.toBeInTheDocument();

    world.onWrite = null;
    await user.click(again.getByRole('button', { name: 'Save' }));
    expect(await title('orders-db-us')).toBeInTheDocument();
    expect(world.writes).toHaveLength(2);
  });

  it('drops an open dialog when the page moves to another CI, so typed values cannot be saved to it', async () => {
    const user = mount();
    await rename(user, 'orders-db-eu');
    await user.click(screen.getByRole('link', { name: 'other CI' }));

    expect(await title('payments-api')).toBeInTheDocument();
    expect(editDialog()).not.toBeInTheDocument();
    expect(world.writes).toEqual([]);
  });
});

describe('CI detail page: delete', () => {
  it('asks first, naming the CI; confirm deletes it, toasts and lands on the CI list', async () => {
    const user = mount();
    const dialog = await openDialog(user, 'Delete');
    expect(dialog.getByText('orders-db')).toBeInTheDocument();
    expect(world.writes).toEqual([]);

    await user.click(dialog.getByRole('button', { name: 'Delete' }));

    expect(await screen.findByText('CI list page')).toBeInTheDocument();
    expect(world.writes).toEqual([{ method: 'delete', url: '/cis/ci-1', body: undefined }]);
    expect(await screen.findByText('Configuration item deleted successfully')).toBeInTheDocument();
  });

  it('cancel sends nothing and stays on the CI', async () => {
    const user = mount();
    const dialog = await openDialog(user, 'Delete');
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));

    expect(deleteDialog()).not.toBeInTheDocument();
    expect(await title('orders-db')).toBeInTheDocument();
    expect(world.writes).toEqual([]);
  });

  it('sends one DELETE however often it is confirmed while unanswered, and cannot be dismissed meanwhile', async () => {
    const answer = hold();
    const user = mount();
    const dialog = await openDialog(user, 'Delete');
    await user.dblClick(dialog.getByRole('button', { name: 'Delete' }));
    await user.click(await dialog.findByRole('button', { name: 'Deleting...' }));
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    await user.keyboard('{Escape}');

    expect(deleteDialog()).toBeInTheDocument();
    expect(world.writes).toHaveLength(1);

    answer({ status: 204 });
    expect(await screen.findByText('CI list page')).toBeInTheDocument();
  });

  it.each([
    [403, { _error: 'Forbidden', _message: "Permission 'write' required" }, "Permission 'write' required"],
    [500, { success: false, message: 'database is down' }, 'database is down'],
    [500, { success: false, error: 'Failed to delete CI' }, 'The configuration item could not be deleted.'],
  ])('keeps the dialog on a %i delete and shows why: %o', async (status, body, reason) => {
    world.onWrite = () => ({ status, body });
    const user = mount();
    const dialog = await openDialog(user, 'Delete');
    await user.click(dialog.getByRole('button', { name: 'Delete' }));

    expect(await dialog.findByText(reason)).toBeInTheDocument();
    expect(deleteDialog()).toBeInTheDocument();
    expect(screen.queryByText('CI list page')).not.toBeInTheDocument();
    expect(screen.queryByText('Configuration item deleted successfully')).not.toBeInTheDocument();

    // A failed delete can be retried.
    world.onWrite = null;
    await user.click(dialog.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('CI list page')).toBeInTheDocument();
    expect(world.writes).toHaveLength(2);
  });

  it('leaves the user where they went when the DELETE is answered after they left the CI', async () => {
    const answer = hold();
    const user = mount();
    const dialog = await openDialog(user, 'Delete');
    await user.click(dialog.getByRole('button', { name: 'Delete' }));
    // In a browser: back or forward, which the open dialog does not block.
    await user.click(screen.getByRole('link', { name: 'other CI' }));
    expect(await title('payments-api')).toBeInTheDocument();

    answer({ status: 204 });
    expect(await screen.findByText('Configuration item deleted successfully')).toBeInTheDocument();
    expect(screen.queryByText('CI list page')).not.toBeInTheDocument();
    expect(await title('payments-api')).toBeInTheDocument();
  });
});
