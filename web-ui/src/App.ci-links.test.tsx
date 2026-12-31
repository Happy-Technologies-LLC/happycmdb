// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-4304: every in-app control that opens one CI reaches a route that shows that CI. The real controls are driven
// and the route is resolved by the real App in the providers main.tsx gives it; the server is played by an axios
// adapter. A new control that opens one CI belongs in the table below.
import { describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import type { Core } from 'cytoscape';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ciFixture } from './tests/fixtures/impactEvidence';

const jwtLike = () => {
  const now = Math.floor(Date.now() / 1000);
  return [btoa(JSON.stringify({ alg: 'HS256' })), btoa(JSON.stringify({ iat: now, exp: now + 900 })), 'sig'].join('.');
};

// The CI under test is the second of two, so a control that opens the wrong one is told apart.
const OTHER = ciFixture('ci-1', 'orders-db');
const TARGET = ciFixture('ci-2', 'payments-api');
const CIS = [OTHER, TARGET];

function answer(url: string, params: Record<string, unknown>): [number, unknown] {
  const ok = (data: unknown, extra: object = {}): [number, unknown] => [200, { success: true, data, ...extra }];
  if (url.endsWith('/auth/refresh')) return ok({ _accessToken: jwtLike(), _expiresIn: 900 });
  if (url.endsWith('/auth/me')) return ok({ _userId: 'u-1', _username: 'alice', _role: 'operator' });
  if (url === '/settings') return ok({});
  if (url === '/cis') return ok(CIS, { pagination: { total: CIS.length, page: 1, limit: 100, totalPages: 1 } });
  if (url === '/relationships') return ok([], { pagination: { total: 0 } });
  if (url === '/itil/incidents') {
    const rows =
      params.status === 'NEW'
        ? [
            {
              id: 'i-1',
              incident_number: 'INC-1',
              title: 'Payments failing',
              priority: 1,
              status: 'NEW',
              affected_ci_id: TARGET.id,
              reported_at: '2026-01-03T00:00:00Z',
            },
          ]
        : [];
    return ok(rows, { pagination: { total: rows.length } });
  }
  if (url === '/analytics/dashboard') {
    return [
      200,
      {
        total_cis: CIS.length,
        by_type: { server: CIS.length },
        by_status: { active: CIS.length },
        by_environment: { production: CIS.length },
        recent_discoveries: [TARGET],
        health_score: null,
        critical_relationships: 0,
      },
    ];
  }
  const [, root, id, part] = url.split('/');
  const ci = root === 'cis' ? CIS.find((c) => c.id === id) : undefined;
  if (ci && !part) return ok(ci);
  if (ci && (part === 'relationships' || part === 'audit')) return ok([]);
  if (ci && part === 'impact') {
    return ok({ ci, upstream: [], downstream: [], impact_score: 0, affected_environments: [] });
  }
  return [404, { success: false, message: 'Not found' }];
}

axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
  const [status, data] = answer(String(config.url), config.params ?? {});
  const response = { data, status, statusText: '', headers: {}, config, request: {} };
  if (status < 400) return response;
  throw new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', config, {}, response);
};
vi.stubGlobal('fetch', async () =>
  new Response(JSON.stringify({ data: null, errors: [{ message: 'Not served in this test' }] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  }),
);

// Dynamic on purpose: the HTTP clients must be created after the adapter and fetch are set.
const { default: App } = await import('./App');
const { AuthProvider } = await import('./contexts/AuthContext');
const { ThemeProvider } = await import('@contexts/ThemeContext');
const { default: CICard } = await import('./components/ci/CICard');
const { default: CIList } = await import('./components/ci/CIList');
const { default: DiscoveryResultsModal } = await import('./components/discovery/DiscoveryResultsModal');

function Where() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}
const location = () => screen.getByTestId('location').textContent ?? '';

const WAIT = { timeout: 10_000 };
const queryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

const openApp = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={queryClient()}>
        <AuthProvider>
          <ThemeProvider>
            <App />
            <Where />
          </ThemeProvider>
        </AuthProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );

type Drive = (user: UserEvent) => Promise<void>;

const click = async (user: UserEvent, role: 'button' | 'tab', name: string | RegExp) =>
  user.click(await screen.findByRole(role, { name }, WAIT));

const tableRow: Drive = async (user) => {
  const table = await screen.findByRole('table', { name: 'Configuration items' }, WAIT);
  await user.click(await within(table).findByText(TARGET.name, {}, WAIT));
};
const viewDetails: Drive = (user) => click(user, 'button', `View details for ${TARGET.name}`);
const quickView: Drive = async (user) => {
  await click(user, 'button', `Quick view ${TARGET.name}`);
  await click(user, 'button', 'Open full record');
};
const card: Drive = async (user) => user.click(await screen.findByRole('heading', { name: TARGET.name }, WAIT));
const inGrid =
  (drive: Drive): Drive =>
  async (user) => {
    await click(user, 'tab', 'Grid');
    await drive(user);
  };

/**
 * jsdom has no canvas and lays nothing out, and Cytoscape needs a 2-D context and a sized, unpadded container to
 * start: a context that draws nothing, and the sizes. All set before the graph mounts, which waits for the CI list.
 */
const graphNode: Drive = async () => {
  const context: object = new Proxy(
    {},
    { get: (_target, key) => (key === 'measureText' ? () => ({ width: 0 }) : () => context) },
  );
  const stubs = [
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never),
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800),
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(600),
  ];
  const unpadded = document.head.appendChild(document.createElement('style'));
  unpadded.textContent = '[role="img"] { padding-top: 0px; padding-right: 0px; padding-bottom: 0px; padding-left: 0px }';
  const host = await screen.findByRole('img', { name: /^Dependency graph of the estate/ }, WAIT);
  const node = await waitFor(() => {
    const found = (host as HTMLElement & { _cyreg?: { cy?: Core } })._cyreg?.cy?.getElementById(TARGET.id);
    expect(found?.length).toBe(1);
    return found!;
  }, WAIT);
  // A tap as Cytoscape reports it: there is no layout to aim a pointer at.
  node.emit('tap');
  stubs.forEach((stub) => stub.mockRestore());
  unpadded.remove();
};

/** A component no page mounts in this form: drive it in a bare router and return the path it navigates to. */
async function navigatedBy(element: React.ReactElement, drive: Drive) {
  render(
    <MemoryRouter initialEntries={['/start']}>
      <QueryClientProvider client={queryClient()}>
        {element}
        <Where />
      </QueryClientProvider>
    </MemoryRouter>,
  );
  await drive(userEvent.setup());
  const path = location();
  cleanup();
  return path;
}

/** Opens the App at `path`, drives the control if there is one, and reports where that ends. */
async function landing(path: string, drive?: Drive) {
  openApp(path);
  if (drive) await drive(userEvent.setup());
  // The CI's page heading or NotFound, whichever shows. Neither is reported by the caller's assertion, with the path.
  const shows = await waitFor(() => {
    const found = screen.queryByRole('heading', { level: 1, name: TARGET.name })
      ? TARGET.name
      : screen.queryByText('Page not found')?.textContent;
    expect(found).toBeTruthy();
    return found;
  }, WAIT).catch(() => 'neither the CI nor NotFound');
  const result = { path: location(), shows };
  cleanup();
  return result;
}

const onPage = (path: string, drive: Drive) => () => landing(path, drive);
const standalone = (element: React.ReactElement, drive: Drive) => async () =>
  landing(await navigatedBy(element, drive));

const discoveryClosed = vi.fn();
const discovery = (
  <DiscoveryResultsModal
    open
    onClose={discoveryClosed}
    jobId="job-1"
    results={[{ id: TARGET.id, name: TARGET.name, type: 'server', source: 'ssh', status: 'active', attributes: {}, confidenceScore: 1 }]}
  />
);

const CONTROLS: Array<[string, () => ReturnType<typeof landing>]> = [
  ['Inventory list: row', onPage('/inventory', tableRow)],
  ['Inventory list: View details', onPage('/inventory', viewDetails)],
  ['Inventory list: quick view', onPage('/inventory', quickView)],
  ['Inventory grid: card', onPage('/inventory', inGrid(card))],
  ['Inventory grid: View details', onPage('/inventory', inGrid(viewDetails))],
  ['Inventory grid: quick view', onPage('/inventory', inGrid(quickView))],
  ['CICard without onView: card', standalone(<CICard ci={TARGET} />, card)],
  ['CICard without onView: View details', standalone(<CICard ci={TARGET} />, viewDetails)],
  ['DiscoveryResultsModal: View', standalone(discovery, (user) => click(user, 'button', 'View'))],
  ['CI list page: row', onPage('/cis', tableRow)],
  ['CI list page: quick view', onPage('/cis', quickView)],
  ['CIList without onView: row', standalone(<CIList />, tableRow)],
  ['CIList without onView: View details', standalone(<CIList />, viewDetails)],
  ['CIList without onView: quick view', standalone(<CIList />, quickView)],
  [
    'Dashboard: recent discoveries entry',
    onPage('/', async (user) => {
      const heading = await screen.findByRole('heading', { name: 'Recent discoveries' }, WAIT);
      await user.click(within(heading.parentElement!).getByRole('button', { name: new RegExp(TARGET.name) }));
    }),
  ],
  ['Estate hub: orbit dot', onPage('/', (user) => click(user, 'button', `${TARGET.name}, ${TARGET.type}`))],
  ['Estate hub: graph node', onPage('/?view=graph', graphNode)],
  ['Estate hub: list row', onPage('/?view=list', tableRow)],
  ['Incident ribbon: Open affected CI', onPage('/', (user) => click(user, 'button', 'Open affected CI'))],
];

describe('in-app CI links', () => {
  it('every control that opens one CI lands on a route that shows that CI', async () => {
    // Compared as one table, so the failure names every broken control at once.
    const reached: unknown[] = [];
    for (const [control, follow] of CONTROLS) reached.push({ control, ...(await follow()) });
    expect(reached).toEqual(
      CONTROLS.map(([control]) => ({ control, path: `/cis/${TARGET.id}`, shows: TARGET.name })),
    );
    expect(discoveryClosed).toHaveBeenCalledTimes(1);
  }, 120_000);
});
