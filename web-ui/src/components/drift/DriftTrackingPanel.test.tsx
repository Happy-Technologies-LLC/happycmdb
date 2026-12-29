// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-4195: the drift panel against a played server. The real API client and hooks talk to an axios adapter; only who
// is signed in is replaced.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const auth = vi.hoisted(() => ({ role: 'operator' as string }));
vi.mock('@contexts/AuthContext', () => ({ useAuth: () => ({ user: { role: auth.role } }) }));

const base = { ci_id: 'ci-1', snapshot_type: 'configuration', created_at: '2026-01-02T03:04:05Z', created_by: 'walt' };
const world = {
  baselines: [] as Array<{ id: string; is_approved: boolean; snapshot_type: string; created_at: string; created_by: string }>,
  posts: [] as string[],
  failing: [] as string[],
  hanging: [] as string[],
};

const { default: axios } = await import('axios');
axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
  const url = String(config.url);
  const reply = (status: number, data: unknown) => {
    const response = { data, status, statusText: '', headers: {}, config, request: {} };
    if (status < 400) return response;
    throw new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', config, {}, response);
  };
  if (world.hanging.includes(url)) return new Promise<never>(() => undefined);
  if (world.failing.includes(url)) return reply(500, { message: 'boom' });
  if (config.method === 'post') {
    world.posts.push(url);
    const approval = /^\/drift\/baseline\/(.+)\/approve$/.exec(url);
    const target = world.baselines.find((row) => row.id === approval?.[1]);
    if (!target) return reply(404, {});
    target.is_approved = true;
    return reply(200, { success: true, data: target });
  }
  if (url === '/drift/history/ci-1') return reply(200, { success: true, data: [] });
  if (url === '/drift/baselines/ci-1') {
    return reply(200, { success: true, data: world.baselines.map((row) => ({ ...row })) });
  }
  if (url === '/drift/baseline/ci-1') {
    const approved = world.baselines.find((row) => row.is_approved && row.snapshot_type === 'configuration');
    return reply(200, { success: true, data: approved ? { ...approved } : null });
  }
  return reply(404, { message: `unplayed ${url}` });
};

const { DriftTrackingPanel } = await import('./DriftTrackingPanel');

const open = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DriftTrackingPanel ciId="ci-1" ciName="orders-db" />
    </QueryClientProvider>
  );
const pendingSection = () => screen.findByRole('region', { name: 'Waiting for approval' });
const detectButton = () => screen.getByRole('button', { name: 'Detect Now' });
const NOT_APPROVED = 'Detect Now is unavailable until a configuration baseline is approved.';

beforeEach(() => {
  auth.role = 'operator';
  world.baselines = [{ ...base, id: 'b-pending', is_approved: false }];
  world.posts = [];
  world.failing = [];
  world.hanging = [];
});

describe('DriftTrackingPanel baseline approval', () => {
  it('shows a writer the pending baseline as waiting for an administrator, with no Approve and no error', async () => {
    open();

    const section = await pendingSection();
    expect(within(section).getByText('configuration baseline')).toBeInTheDocument();
    expect(within(section).getByText('waiting for an administrator')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/failed|could not/i)).toBeNull();
  });

  it('shows a viewer the pending baseline without write or approve controls', async () => {
    auth.role = 'viewer';
    open();

    expect(within(await pendingSection()).getByText('waiting for an administrator')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /approve|detect|create baseline/i })).toBeNull();
    expect(screen.queryByText(NOT_APPROVED)).toBeNull();
  });

  it('disables Detect with the reason until a baseline is approved', async () => {
    open();

    expect(await screen.findByText(NOT_APPROVED)).toBeInTheDocument();
    expect(detectButton()).toBeDisabled();
    expect(detectButton()).toHaveAccessibleDescription(NOT_APPROVED);
  });

  it('lets an administrator approve only after confirming, then enables Detect', async () => {
    auth.role = 'admin';
    open();
    const approve = () =>
      pendingSection().then((section) => within(section).getByRole('button', { name: /^Approve configuration baseline/ }));

    await userEvent.click(await approve());
    expect(screen.getByRole('dialog', { name: 'Approve this baseline?' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(world.posts).toEqual([]);

    await userEvent.click(await approve());
    expect(world.posts).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Approve baseline' }));

    await waitFor(() => expect(detectButton()).toBeEnabled());
    expect(world.posts).toEqual(['/drift/baseline/b-pending/approve']);
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Waiting for approval' })).toBeNull());
    expect(screen.queryByText(NOT_APPROVED)).toBeNull();
    expect(screen.getByText('Current Approved Baseline')).toBeInTheDocument();
  });

  it('lists only unapproved baselines as waiting', async () => {
    world.baselines = [
      { ...base, id: 'b-done', is_approved: true },
      { ...base, id: 'b-pending', snapshot_type: 'relationships', is_approved: false },
    ];
    open();

    const rows = within(await pendingSection()).getAllByRole('listitem');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('relationships baseline');
  });

  it('says so when the baseline list cannot be read', async () => {
    world.failing = ['/drift/baselines/ci-1'];
    open();

    expect(await screen.findByRole('alert')).toHaveTextContent("Could not load this CI's baselines.");
  });

  it.each([
    ['failing' as const, 'Detect Now is unavailable: the approved baseline could not be read.'],
    ['hanging' as const, 'Detect Now is unavailable while the approved baseline is loading.'],
  ])('keeps Detect disabled while the approved-baseline read is %s', async (state, reason) => {
    world[state] = ['/drift/baseline/ci-1'];
    open();

    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(detectButton()).toBeDisabled();
  });
});
