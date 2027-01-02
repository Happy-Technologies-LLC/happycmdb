// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-4360: the Relationships tab of a CI with no type, or with a type the web UI has no icon for. The real
// service and hooks talk to an axios stand-in; Icon is stubbed so the assertions can read its name and size.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { request, apiClient } = vi.hoisted(() => {
  const request = { get: vi.fn() };
  const apiClient = { ...request, interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } } };
  return { request, apiClient };
});

vi.mock('axios', () => ({ default: { create: vi.fn(() => apiClient) } }));
vi.mock('../drift/DriftTrackingPanel', () => ({ default: () => null }));
vi.mock('./AuditHistory', () => ({ default: () => null }));
vi.mock('@happy-technologies/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@happy-technologies/design-system')>()),
  Icon: ({ name, size }: { name: string; size?: number }) => <span data-icon={name} data-size={size} />,
}));

import CIDetail from './CIDetail';
import type { CI, CIRelationship, CIType } from '../../services/ci.service';
import { ciFixture } from '../../tests/fixtures/impactEvidence';

const FOCAL = 'ci-focal';

/** A CI as the API may send it: any type string, null, or none. */
const ciOfType = (id: string, name: string, type: string | null | undefined): CI => ({
  ...ciFixture(id, name),
  type: type as CIType,
});

const dependsOn = (id: string, source: CI, target: CI): CIRelationship => ({
  id,
  type: 'DEPENDS_ON',
  source_ci_id: source.id,
  target_ci_id: target.id,
  source_ci: source,
  target_ci: target,
  created_at: '2026-01-01T00:00:00Z',
});

async function openRelationshipsTab(focal: CI, upstream: CI[], downstream: CI[]) {
  const rows = [
    ...upstream.map((ci) => dependsOn(`up-${ci.id}`, ci, focal)),
    ...downstream.map((ci) => dependsOn(`down-${ci.id}`, focal, ci)),
  ];
  request.get.mockImplementation(async (url: string) => {
    if (url === `/cis/${FOCAL}`) return { data: { success: true, data: focal } };
    if (url === `/cis/${FOCAL}/relationships`) return { data: { success: true, data: rows } };
    if (url === `/cis/${FOCAL}/impact`) {
      return {
        data: { success: true, data: { ci: focal, upstream, downstream, impact_score: 0, affected_environments: [] } },
      };
    }
    throw new Error(`unexpected GET ${url}`);
  });
  const user = userEvent.setup();
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}>
        <CIDetail ciId={FOCAL} />
      </QueryClientProvider>
    </MemoryRouter>
  );
  await user.click(await screen.findByRole('tab', { name: 'Relationships' }));
  await screen.findByText('Dependency topology');
}

/** The focal node of the topology (the page heading, which also carries the name, is outside the tab panel). */
const focalNode = () => within(screen.getByRole('tabpanel')).getByText('focal-ci').parentElement as HTMLElement;
/** The card of one neighbour: its icon, name and relationship type. */
const neighbourCard = (name: string) => screen.getByText(name).parentElement!.parentElement as HTMLElement;
const icons = (node: HTMLElement) =>
  Array.from(node.querySelectorAll('[data-icon]'), (icon) => [
    icon.getAttribute('data-icon'),
    icon.getAttribute('data-size'),
  ]);

const upstreamServer = ciFixture('ci-up', 'upstream-ci');
const downstreamServer = ciFixture('ci-down', 'downstream-ci');

describe('CIDetail relationships tab for a CI with no known type', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([undefined, null, ''])(
    'renders the relationships of a CI whose type is %j with a fallback icon and label',
    async (type) => {
      await openRelationshipsTab(ciOfType(FOCAL, 'focal-ci', type), [upstreamServer], [downstreamServer]);

      expect(screen.getByText('upstream-ci')).toBeInTheDocument();
      expect(screen.getByText('downstream-ci')).toBeInTheDocument();
      expect(icons(focalNode())).toEqual([['question', '24']]);
      expect(within(focalNode()).getByText('Unknown type · production')).toBeInTheDocument();
    }
  );

  it('renders a CI whose type has no icon with the fallback icon and its own type as the label', async () => {
    await openRelationshipsTab(ciOfType(FOCAL, 'focal-ci', 'ai-model'), [upstreamServer], [downstreamServer]);

    expect(screen.getByText('upstream-ci')).toBeInTheDocument();
  it('renders the Relationships tab when the CI and its neighbours all have no type', async () => {
    await openRelationshipsTab(
      ciOfType(FOCAL, 'focal-ci', undefined),
      [ciOfType('ci-up', 'upstream-ci', null)],
      [ciOfType('ci-down', 'downstream-ci', undefined)]
    );

    expect(icons(focalNode())).toEqual([['question', '24']]);
    expect(within(focalNode()).getByText('Unknown type · production')).toBeInTheDocument();
    expect(icons(neighbourCard('upstream-ci'))).toEqual([['question', '16']]);
    expect(icons(neighbourCard('downstream-ci'))).toEqual([['question', '16']]);
  });

    expect(screen.getByText('downstream-ci')).toBeInTheDocument();
    expect(icons(focalNode())).toEqual([['question', '24']]);
    expect(within(focalNode()).getByText('ai model · production')).toBeInTheDocument();
  });

  it('gives upstream and downstream neighbours with no known type the fallback icon', async () => {
    await openRelationshipsTab(
      ciFixture(FOCAL, 'focal-ci'),
      [ciOfType('ci-u1', 'untyped-upstream', undefined), ciOfType('ci-u2', 'model-upstream', 'ai-model')],
      [ciOfType('ci-d1', 'untyped-downstream', null), ciOfType('ci-d2', 'model-downstream', 'ai-model')]
    );

    for (const name of ['untyped-upstream', 'model-upstream', 'untyped-downstream', 'model-downstream']) {
      expect(icons(neighbourCard(name)), name).toEqual([['question', '16']]);
    }
  });

  it('keeps the icon and label of a known type on the focal node and its neighbours', async () => {
    await openRelationshipsTab(
      ciOfType(FOCAL, 'focal-ci', 'virtual-machine'),
      [ciOfType('ci-up', 'upstream-ci', 'database')],
      [ciOfType('ci-down', 'downstream-ci', 'container')]
    );

    expect(icons(focalNode())).toEqual([['cloud', '24']]);
    expect(within(focalNode()).getByText('virtual machine · production')).toBeInTheDocument();
    expect(icons(neighbourCard('upstream-ci'))).toEqual([['database', '16']]);
    expect(icons(neighbourCard('downstream-ci'))).toEqual([['cube', '16']]);
  });
});
