// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-4187: search, category and paging are the server's; an edited affinity is saved and the scope is fixed on edit.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const { request } = vi.hoisted(() => ({ request: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
// The credential client is the real one; only the wire is replaced.
vi.mock('axios', async () => ({ ...(await vi.importActual<object>('axios')), default: { create: () => ({ ...request, interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } } }) } }));
vi.mock('@/contexts/ToastContext', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock('@happy-technologies/design-system', async (importOriginal) => ({ ...(await importOriginal<object>()), Icon: () => null, Eyebrow: () => null }));
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => true }));

import { Credentials } from './Credentials';

const row = (name: string) => ({ id: name, name, protocol: 'ssh_key', scope: 'universal', tags: [], created_at: '2026-10-01T00:00:00Z' });
let stored: Record<string, unknown>;
let total: number;

/** What each list request asked the server for. */
const asked = () =>
  request.get.mock.calls
    .map(([url]) => url as string)
    .filter((url) => url.startsWith('/credentials?'))
    .map((url) => Object.fromEntries(new URLSearchParams(url.split('?')[1])));
const answer = (data: unknown[], count = total) => ({ data: { success: true, data, count: data.length, total: count } });
/** The requested page of `total` rows, named after their position. */
const page = (url: string) => {
  const query = new URLSearchParams(url.split('?')[1]);
  const offset = Number(query.get('offset') ?? 0);
  const size = Math.max(0, Math.min(Number(query.get('limit')), total - offset));
  return answer(Array.from({ length: size }, (_, i) => row(`cred-${offset + i + 1}`)));
};

beforeEach(() => {
  vi.clearAllMocks();
  total = 25;
  stored = { ...row('cred-1'), affinity: { priority: 5 }, credentials: '***REDACTED***' };
  request.get.mockImplementation(async (url: string) => (url.startsWith('/credentials?') ? page(url) : { data: { success: true, data: stored } }));
  request.put.mockResolvedValue({ data: { success: true, data: {} } });
  request.delete.mockResolvedValue({ data: { success: true } });
});
afterEach(cleanup);

const pager = () => screen.getByRole('navigation', { name: 'Pagination' });
const showing = (text: string) => waitFor(() => expect(pager()).toHaveTextContent(text));
const next = () => fireEvent.click(within(pager()).getByRole('button', { name: 'Next' }));
const search = (value: string) => fireEvent.change(screen.getByRole('textbox', { name: 'Search credentials' }), { target: { value } });
const choose = (name: 'Category' | 'Protocol', value: string) => fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } });

describe('Credentials list', () => {
  it('asks for pages by offset and takes the total from the server', async () => {
    render(<Credentials />);
    await showing('Showing 1–10 of 25');
    next();
    await showing('Showing 11–20 of 25');
    next();
    await showing('Showing 21–25 of 25');
    expect(await screen.findByText('cred-25')).toBeInTheDocument();
    expect(asked()).toEqual([{ limit: '10' }, { limit: '10', offset: '10' }, { limit: '10', offset: '20' }]);
  });

  it('sends the typed search once, after a pause, and the chosen category to the server', async () => {
    render(<Credentials />);
    await screen.findByText('cred-1');
    for (const typed of ['p', 'pr', ' prod ']) search(typed);
    await waitFor(() => expect(asked()).toHaveLength(2), { timeout: 3000 });
    expect(asked()[1]).toEqual({ limit: '10', search: 'prod' });
    // The server's rows are shown as they come: an SSH key returned for the connector group is not filtered out here.
    choose('Category', 'connector');
    await waitFor(() => expect(asked()).toHaveLength(3));
    expect(asked()[2]).toEqual({ limit: '10', search: 'prod', category: 'connector' });
    await showing('Showing 1–10 of 25');
    expect(screen.getByText('cred-1')).toBeInTheDocument();
  });

  it.each([
    ['search', () => search('prod'), { limit: '10', search: 'prod' }],
    ['category', () => choose('Category', 'discovery'), { limit: '10', category: 'discovery' }],
    ['protocol', () => choose('Protocol', 'ssh_key'), { limit: '10', protocol: 'ssh_key' }],
  ])('goes back to the first page when the %s changes', async (_name, change, expected) => {
    render(<Credentials />);
    await showing('Showing 1–10 of 25');
    next();
    await showing('Showing 11–20 of 25');
    change();
    // The pager turns to the first page before the request is sent: wait for the request itself.
    await waitFor(() => expect(asked().slice(2)).toEqual([expected]), { timeout: 3000 });
    await showing('Showing 1–10 of 25');
  });

  it('keeps the newer search when an earlier request answers last', async () => {
    let answerSlow!: (value: unknown) => void;
    request.get.mockImplementation(async (url: string) => {
      const query = new URLSearchParams(url.split('?')[1]).get('search');
      if (query === 'slow') return new Promise((resolve) => (answerSlow = resolve));
      return answer([row(query ?? 'all')], 1);
    });
    render(<Credentials />);
    await screen.findByText('all');
    search('slow');
    await waitFor(() => expect(asked()).toHaveLength(2), { timeout: 3000 });
    search('fast');
    await screen.findByText('fast', undefined, { timeout: 3000 });
    answerSlow(answer([row('slow')], 1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText('fast')).toBeInTheDocument();
    expect(screen.queryByText('slow')).not.toBeInTheDocument();
  });

  it('steps back a page when the last row of the last page is deleted', async () => {
    total = 11;
    render(<Credentials />);
    await showing('Showing 1–10 of 11');
    next();
    await showing('Showing 11–11 of 11');
    stored = { ...stored, id: 'cred-11', name: 'cred-11' };
    request.delete.mockImplementation(async () => {
      total = 10;
      return { data: { success: true } };
    });
    fireEvent.click(screen.getByTitle('Delete'));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete credential' })).getByRole('button', { name: 'Delete' }));
    await showing('Showing 1–10 of 10');
    expect(screen.getByText('cred-10')).toBeInTheDocument();
  });
});

describe('Credentials edit', () => {
  const openEdit = async () => {
    total = 1;
    render(<Credentials />);
    fireEvent.click(await screen.findByTitle('Edit'));
    return screen.findByRole('dialog', { name: 'Edit credential' });
  };
  const environment = (dialog: HTMLElement, name: string) => within(within(dialog).getByRole('group', { name: 'Environments' })).getByRole('button', { name });
  const save = async (dialog: HTMLElement) => {
    fireEvent.click(within(dialog).getByRole('button', { name: /save credential/i }));
    await waitFor(() => expect(request.put).toHaveBeenCalledTimes(1));
    return request.put.mock.calls[0];
  };

  it('saves a changed affinity, still without credentials when no secret was typed', async () => {
    stored = { ...stored, affinity: { priority: 7, networks: ['10.0.0.0/8'] } };
    const dialog = await openEdit();
    fireEvent.click(environment(dialog, 'production'));
    const [url, body] = await save(dialog);
    expect(url).toBe('/credentials/cred-1');
    expect(body.affinity).toEqual({ priority: 7, networks: ['10.0.0.0/8'], environments: ['production'] });
    expect(body).not.toHaveProperty('credentials');
  });

  it.each([
    ['stored hints', { priority: 7, environments: ['staging'] }],
    ['an empty object', {}],
    ['none', undefined],
  ])('sends no affinity when it was not changed (%s)', async (_name, affinity) => {
    stored = { ...stored, affinity };
    const [, body] = await save(await openEdit());
    expect(body).not.toHaveProperty('affinity');
  });

  it('sends no affinity when an entry was added and removed again', async () => {
    const dialog = await openEdit();
    fireEvent.click(environment(dialog, 'production'));
    fireEvent.click(environment(dialog, 'production'));
    const [, body] = await save(dialog);
    expect(body).not.toHaveProperty('affinity');
  });

  it('does not let the scope be changed on edit', async () => {
    const dialog = await openEdit();
    expect(dialog.querySelector('#scope')).toBeDisabled();
  });

  it('lets the scope be chosen on create', async () => {
    render(<Credentials />);
    fireEvent.click(await screen.findByRole('button', { name: /create credential/i }));
    const dialog = await screen.findByRole('dialog', { name: 'Create credential' });
    expect(dialog.querySelector('#scope')).toBeEnabled();
  });
});
