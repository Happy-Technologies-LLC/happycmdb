// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-4186: the discovery definition form submits everything it shows. Real design system.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/lib/api-client';
import type { DiscoveryDefinition } from '../../services/discovery.service';
import { DiscoveryDefinitionForm } from './DiscoveryDefinitionForm';

vi.mock('@/lib/api-client', () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => true }));
vi.mock('../../hooks/useCredentials', () => ({
  useCredentials: () => ({ credentials: [], loading: false, error: null, loadCredentials: vi.fn() }),
}));

const alpha = {
  id: 'id-alpha',
  agent_id: 'agent-alpha',
  hostname: 'alpha.example.invalid',
  status: 'active',
  provider_capabilities: ['nmap'],
  reachable_networks: ['10.0.0.0/8'],
  last_heartbeat_at: '2026-01-01T00:00:00.000Z',
};

const definition = (extra: Partial<DiscoveryDefinition> = {}): DiscoveryDefinition => ({
  id: 'def-1',
  name: 'lab scan',
  description: 'before',
  provider: 'nmap',
  method: 'agentless',
  config: { targets: ['8.8.8.8'] },
  schedule: { enabled: false },
  active: true,
  created_by: 'user-1',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  ...extra,
});

const onSubmit = vi.fn();
/** Fires for every submit of the form element, whether or not validation lets it through to `onSubmit`. */
const formSubmitted = vi.fn();

function renderForm(stored?: DiscoveryDefinition) {
  const { container } = render(<DiscoveryDefinitionForm definition={stored} onSubmit={onSubmit} onCancel={vi.fn()} />);
  container.querySelector('form')?.addEventListener('submit', formSubmitted);
  return userEvent.setup();
}

type User = ReturnType<typeof userEvent.setup>;
const save = (user: User) => user.click(screen.getByRole('button', { name: /^(create|update) definition$/i }));
const submitted = () => onSubmit.mock.calls[0][0];
const button = (name: string) => screen.getByRole('button', { name });
const addRow = (user: User) => user.click(button('Add Field Mapping'));
const agentSelect = () => screen.getByRole('combobox', { name: /discovery agent/i });
async function pick(user: User, select: RegExp, option: RegExp) {
  await user.click(screen.getByRole('combobox', { name: select }));
  await user.click(screen.getByRole('option', { name: option }));
}
async function fillRequired(user: User) {
  await user.type(screen.getByLabelText(/^name/i), 'lab scan');
  await user.type(screen.getByLabelText(/target ip ranges/i), '8.8.8.8');
}

beforeEach(() => {
  onSubmit.mockReset();
  formSubmitted.mockReset();
  vi.mocked(apiClient.get).mockReset().mockResolvedValue({ success: true, data: [alpha] });
  vi.mocked(apiClient.post).mockReset().mockResolvedValue({ success: true, data: { agent_id: 'agent-alpha' } });
});
afterEach(cleanup);

describe('field mappings', () => {
  it('keeps a new empty row until it is filled or removed, and leaves a blank row out of the save', async () => {
    const user = renderForm();
    await fillRequired(user);

    await addRow(user);
    expect(screen.getByRole('heading', { name: 'Mapping #1' })).toBeInTheDocument();
    await user.click(button('Done'));
    expect(screen.getAllByText('(empty)')).toHaveLength(2);
    expect(onSubmit).not.toHaveBeenCalled();

    await save(user);
    expect(submitted().field_mappings).toEqual({});
  });

  it('adds, edits and removes rows without ever submitting the form', async () => {
    const user = renderForm();
    await fillRequired(user);

    await addRow(user);
    await user.type(screen.getByLabelText('Source Field'), '{Enter}');
    await user.type(screen.getByLabelText('Source Field'), 'sys_id{Enter}');
    await user.selectOptions(screen.getByLabelText('Target Field'), 'custom');
    await user.type(screen.getByLabelText('Target Field'), '{Enter}');
    await user.click(button('Add'));
    await user.type(screen.getByLabelText('Target Field'), 'rack{Enter}');
    await user.selectOptions(screen.getByLabelText('Target Field'), 'custom');
    await user.type(screen.getByLabelText('Target Field'), 'shelf');
    await user.click(button('Add'));
    await user.selectOptions(screen.getByLabelText('Target Field'), 'custom');
    // The builder's Cancel comes before the form's own in the page.
    await user.click(screen.getAllByRole('button', { name: 'Cancel' })[0]);
    await user.click(button('Done'));
    await user.click(screen.getByText('sys_id'));
    await user.click(button('Delete mapping'));
    expect(formSubmitted).not.toHaveBeenCalled();

    await save(user);
    expect(formSubmitted).toHaveBeenCalledTimes(1);
  });

  const expectIncompleteRowRefused = async (fill: (user: User) => Promise<void>) => {
    const user = renderForm(definition());

    await addRow(user);
    await fill(user);
    await save(user);

    expect(screen.getByText('Each field mapping needs both a source field and a target field')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  };

  it('blocks the save and says why when a row has only a source field', async () => {
    await expectIncompleteRowRefused((user) => user.type(screen.getByLabelText('Source Field'), 'sys_id'));
  });

  it('blocks the save and says why when a row has only a target field', async () => {
    await expectIncompleteRowRefused((user) => user.selectOptions(screen.getByLabelText('Target Field'), 'name'));
  });

  it('blocks the save and says why when two rows have the same target field', async () => {
    const user = renderForm(definition({ field_mappings: { name: 'Name' } }));

    await addRow(user);
    await user.type(screen.getByLabelText('Source Field'), 'sys_name');
    await user.selectOptions(screen.getByLabelText('Target Field'), 'name');
    await save(user);

    expect(screen.getByText('Two field mappings have the same target field')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('blocks the save and names the row while a custom target name is neither added nor cancelled', async () => {
    const user = renderForm(definition({ field_mappings: { name: 'Name', hostname: 'Host' } }));
    const openRow = (source: string) => user.click(screen.getByText(source, { selector: 'span' }));
    const nameCustomTarget = async (name: string) => {
      await user.selectOptions(screen.getByLabelText('Target Field'), 'custom');
      await user.type(screen.getByLabelText('Target Field'), name);
    };

    await openRow('Name');
    await nameCustomTarget('rack');
    await save(user);
    expect(screen.getByText('Add or cancel the custom field name in mapping #1 before saving')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();

    // Neither closing the row nor naming a custom target on another one forgets the typed name.
    await user.click(button('Done'));
    await openRow('Host');
    await nameCustomTarget('shelf');
    await user.click(button('Add'));
    await save(user);
    expect(onSubmit).not.toHaveBeenCalled();

    await user.click(button('Done'));
    await openRow('Name');
    expect(screen.getByLabelText('Target Field')).toHaveValue('rack');
    await user.click(button('Add'));
    await save(user);
    expect(submitted().field_mappings).toEqual({ rack: 'Name', shelf: 'Host' });
  });

  it.each([
    ['cancelled', 'Cancel', { name: 'Name' }],
    ['deleted with its row', 'Delete mapping', {}],
  ])('saves once the open custom target name is %s', async (_how, control, expected) => {
    const user = renderForm(definition({ field_mappings: { name: 'Name' } }));

    await user.click(screen.getByText('Name', { selector: 'span' }));
    await user.selectOptions(screen.getByLabelText('Target Field'), 'custom');
    // The builder's Cancel comes before the form's own in the page.
    await user.click(screen.getAllByRole('button', { name: control })[0]);
    await save(user);

    expect(submitted().field_mappings).toEqual(expected);
  });

  it('submits saved mappings unchanged, and an empty map once every row is removed', async () => {
    const stored = { name: 'Name', ip_address: 'PrivateIpAddress' };
    const user = renderForm(definition({ field_mappings: stored }));

    await save(user);
    expect(submitted().field_mappings).toEqual(stored);

    onSubmit.mockReset();
    for (const source of ['Name', 'PrivateIpAddress']) {
      await user.click(screen.getByText(source, { selector: 'span' }));
      await user.click(button('Delete mapping'));
    }
    await save(user);
    expect(submitted().field_mappings).toEqual({});
  });

  it('offers no transformation, default value or required control', async () => {
    const user = renderForm();

    await addRow(user);

    expect(screen.getByLabelText('Source Field')).toBeInTheDocument();
    expect(screen.queryByLabelText('Transformation Type')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Default Value (Optional)')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Required field' })).not.toBeInTheDocument();
  });
});

describe('agent', () => {
  it('shows the stored agent as chosen when editing and submits it', async () => {
    const user = renderForm(definition({ method: 'agent', agentId: 'agent-alpha' }));

    expect(await screen.findByText('Selected Agent Details:')).toBeVisible();
    expect(agentSelect()).toHaveTextContent('alpha.example.invalid');
    await save(user);

    expect(submitted()).toMatchObject({ method: 'agent', agentId: 'agent-alpha' });
  });

  it('keeps a stored agent that is not active selected, labelled as such, and submits it', async () => {
    const user = renderForm(definition({ method: 'agent', agentId: 'agent-gone' }));

    await waitFor(() => expect(agentSelect()).toHaveTextContent('agent-gone (not active)'));
    expect(screen.queryByText('Loading...')).not.toBeInTheDocument();
    await save(user);

    expect(submitted().agentId).toBe('agent-gone');
  });

  it('blocks the save with a message until an agent is chosen, and offers no auto-select', async () => {
    const user = renderForm();
    await fillRequired(user);
    await pick(user, /discovery method/i, /agent-based/i);
    await screen.findByText('alpha.example.invalid', { selector: 'code' });
    expect(agentSelect()).toHaveTextContent('Choose an agent');

    await save(user);
    expect(screen.getByText('Choose an agent for agent-based discovery')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.queryByText(/auto-select|smart routing/i)).not.toBeInTheDocument();

    await pick(user, /discovery agent/i, /alpha\.example\.invalid/);
    await save(user);
    expect(submitted()).toMatchObject({ method: 'agent', agentId: 'agent-alpha' });
  });

  it('forgets the chosen agent when the provider changes', async () => {
    const user = renderForm();
    await fillRequired(user);
    await pick(user, /discovery method/i, /agent-based/i);
    await screen.findByText('alpha.example.invalid', { selector: 'code' });
    await pick(user, /discovery agent/i, /alpha\.example\.invalid/);

    await pick(user, /provider/i, /snmp/i);
    await waitFor(() => expect(agentSelect()).toHaveTextContent('Choose an agent'));
    await save(user);

    expect(screen.getByText('Choose an agent for agent-based discovery')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe('schedule and description', () => {
  it.each([
    ['0 2 * * *', true],
    ['0 2 * * *', false],
    ['30 4 * * 3', true],
    ['*/15 1-5 * * 1-5', false],
  ])('submits the stored cron %s untouched, byte for byte (active: %s)', async (cronExpression, active) => {
    const user = renderForm(definition({ active, schedule: { enabled: active, cronExpression } }));

    await save(user);

    expect(submitted().schedule).toEqual({ enabled: true, cronExpression });
  });

  it.each([
    ['30 * * * *', 'At what time?', 'Choose a time'],
    ['0 2 * * *', 'At what time?', 'Choose a time'],
    ['0 2 5 * *', 'On which day of the month?', 'Choose a day of the month'],
  ])('blocks the save of %s while the control "%s" is cleared', async (cronExpression, control, prompt) => {
    const user = renderForm(definition({ schedule: { enabled: true, cronExpression } }));
    const toggle = () => user.click(screen.getByRole('switch', { name: 'Enable Schedule' }));

    await user.clear(screen.getByLabelText(control));
    expect(screen.getByText(prompt)).toBeInTheDocument();
    await save(user);
    expect(formSubmitted).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();

    // Off and on rebuilds the controls from the expression the form holds: still the last whole one.
    await toggle();
    await toggle();
    await save(user);
    expect(submitted().schedule).toEqual({ enabled: true, cronExpression });
  });

  it.each(['0 0 2 * * *', '0 0 1 1 *', '*/15 1-5 * * 1-5', '0 9 * * 7', '* 5 * * *', '0 9 1 * 1'])(
    'summarizes %s, which the controls cannot express, as stored, and saves it untouched',
    async (cronExpression) => {
      const user = renderForm(definition({ schedule: { enabled: true, cronExpression } }));

      expect(screen.getByText(cronExpression)).toBeInTheDocument();
      await save(user);
      expect(submitted().schedule).toEqual({ enabled: true, cronExpression });
    },
  );

  it.each([
    ['* * * * *', 'Every minute'],
    ['30 * * * *', 'Every hour at 30 minutes past'],
    ['0 2 * * *', 'Every day at 02:00'],
    ['30 4 * * 3', 'Every Wednesday at 04:30'],
    ['00 09 5 * *', 'Day 5 of every month at 09:00'],
  ])('summarizes %s in words', (cronExpression, summary) => {
    renderForm(definition({ schedule: { enabled: true, cronExpression } }));

    // The frequency select names "Every minute" too, in a span.
    expect(screen.getByText(summary, { selector: 'div' })).toBeInTheDocument();
  });

  it('submits a disabled schedule with no cron once it is turned off', async () => {
    const user = renderForm(definition({ schedule: { enabled: true, cronExpression: '0 2 * * *' } }));

    await user.click(screen.getByRole('switch', { name: 'Enable Schedule' }));
    await save(user);

    expect(submitted().schedule).toEqual({ enabled: false, cronExpression: undefined });
  });

  it('submits an emptied description as an empty string', async () => {
    const user = renderForm(definition());

    await user.clear(screen.getByLabelText('Description'));
    await save(user);

    expect(submitted().description).toBe('');
  });
});
