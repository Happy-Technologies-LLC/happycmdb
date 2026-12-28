// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { apiClient } = vi.hoisted(() => ({ apiClient: { get: vi.fn(), put: vi.fn() } }));
vi.mock('../../services/api', () => ({ apiClient }));

import { GeneralSettings } from './GeneralSettings';
import { usePreferencesStore } from '../../stores/usePreferencesStore';

/** The settings route: a save replaces the stored object, and both answers carry it. */
let server: Record<string, unknown>;
const answer = () => ({ data: { success: true, data: { ...server } } });

const pick = async (user: ReturnType<typeof userEvent.setup>, field: string, option: string) => {
  await user.click(screen.getByRole('combobox', { name: field }));
  await user.click(screen.getByRole('option', { name: option }));
};
const shows = (field: string) => screen.getByRole('combobox', { name: field });
const save = () => screen.getByRole('button', { name: 'Save Settings' });
const loaded = async () => {
  render(<GeneralSettings />);
  await waitFor(() => expect(save()).toBeEnabled());
};
/** The body of the latest PUT. */
const sent = () => apiClient.put.mock.lastCall![1] as Record<string, unknown>;

describe('GeneralSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    server = {};
    usePreferencesStore.getState().clear();
    apiClient.get.mockImplementation(async () => answer());
    apiClient.put.mockImplementation(async (_path: string, body: Record<string, unknown>) => {
      server = { ...body };
      return answer();
    });
  });

  it('with nothing stored shows Browser default, and an untouched save adds no zone or format', async () => {
    const user = userEvent.setup();
    await loaded();
    expect(apiClient.get).toHaveBeenCalledExactlyOnceWith('/settings');
    expect(shows('Language')).toHaveTextContent('English');
    expect(shows('Timezone')).toHaveTextContent('Browser default');
    expect(shows('Date Format')).toHaveTextContent('Browser default');
    expect(shows('Default Page')).toHaveTextContent('Dashboard');

    await user.click(save());

    expect(apiClient.put).toHaveBeenCalledExactlyOnceWith('/settings', { language: 'en', defaultPage: '/' });
    expect(sent()).not.toHaveProperty('timezone');
    expect(sent()).not.toHaveProperty('dateFormat');
    expect(await screen.findByText('Settings saved successfully')).toBeInTheDocument();
  });

  it('offers English and no untranslated language', async () => {
    const user = userEvent.setup();
    await loaded();
    await user.click(shows('Language'));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['English']);
  });

  it('shows each saved value again after a reload', async () => {
    const user = userEvent.setup();
    await loaded();
    await pick(user, 'Timezone', 'Europe/Paris');
    await pick(user, 'Date Format', 'YYYY-MM-DD');
    await pick(user, 'Default Page', 'Estate graph');
    await user.click(save());
    await screen.findByText('Settings saved successfully');
    expect(sent()).toEqual({ language: 'en', timezone: 'Europe/Paris', dateFormat: 'YYYY-MM-DD', defaultPage: '/?view=graph' });

    cleanup();
    await loaded();

    expect(shows('Timezone')).toHaveTextContent('Europe/Paris');
    expect(shows('Date Format')).toHaveTextContent('YYYY-MM-DD');
    expect(shows('Default Page')).toHaveTextContent('Estate graph');
  });

  it('sends stored values back unchanged on an untouched save, including ones it does not offer', async () => {
    const user = userEvent.setup();
    const stored = {
      language: 'fr', timezone: 'Asia/Kolkata', dateFormat: 'D MMM', defaultPage: '/dashboard', theme: 'kept',
    };
    server = { ...stored };
    await loaded();
    expect(shows('Language')).toHaveTextContent('English');
    expect(shows('Timezone')).toHaveTextContent('Asia/Kolkata');
    expect(shows('Date Format')).toHaveTextContent('D MMM');
    expect(shows('Default Page')).toHaveTextContent('Dashboard');

    await user.click(save());
    await screen.findByText('Settings saved successfully');

    expect(apiClient.put).toHaveBeenCalledExactlyOnceWith('/settings', stored);
  });

  it('overlays only the changed field on the stored settings', async () => {
    const user = userEvent.setup();
    server = { language: 'de', timezone: 'Europe/London', defaultPage: '/cis' };
    await loaded();
    await pick(user, 'Default Page', 'Jobs');
    await user.click(save());

    expect(apiClient.put).toHaveBeenCalledExactlyOnceWith('/settings', {
      language: 'de', timezone: 'Europe/London', defaultPage: '/jobs',
    });
  });

  it('removes a stored zone and format when Browser default is chosen, and keeps them removed', async () => {
    const user = userEvent.setup();
    server = { language: 'en', timezone: 'Europe/Paris', dateFormat: 'YYYY-MM-DD', defaultPage: '/' };
    await loaded();
    await pick(user, 'Timezone', 'Browser default');
    await pick(user, 'Date Format', 'Browser default');
    await user.click(save());
    await screen.findByText('Settings saved successfully');
    expect(sent()).not.toHaveProperty('timezone');
    expect(sent()).not.toHaveProperty('dateFormat');
    expect(usePreferencesStore.getState().settings).toEqual({ language: 'en', defaultPage: '/' });

    cleanup();
    await loaded();
    expect(shows('Timezone')).toHaveTextContent('Browser default');
    expect(shows('Date Format')).toHaveTextContent('Browser default');
    await user.click(save());

    expect(apiClient.put).toHaveBeenCalledTimes(2);
    expect(sent()).not.toHaveProperty('timezone');
    expect(sent()).not.toHaveProperty('dateFormat');
  });

  it('cannot save while the stored settings are still being read', async () => {
    const user = userEvent.setup();
    apiClient.get.mockReturnValue(new Promise(() => undefined));
    render(<GeneralSettings />);

    expect(save()).toBeDisabled();
    expect(shows('Timezone')).toBeDisabled();
    await user.click(save());
    expect(apiClient.put).not.toHaveBeenCalled();
  });

  it.each([
    ['is refused', () => Promise.reject({ response: { status: 500, data: { message: 'Internal error' } } }), 'Internal error'],
    ['never reaches the server', () => Promise.reject(new Error('offline')), 'Failed to load settings'],
    ['holds no settings object', () => Promise.resolve({ data: '<html></html>' }), 'Failed to load settings'],
  ])('shows an error and stays unsavable when the read %s', async (_name, read, message) => {
    const user = userEvent.setup();
    apiClient.get.mockImplementation(read);
    render(<GeneralSettings />);

    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(save()).toBeDisabled();
    await user.click(save());
    expect(apiClient.put).not.toHaveBeenCalled();
  });

  it('drops a save answered after the user signed out', async () => {
    const user = userEvent.setup();
    const held = Promise.withResolvers<unknown>();
    apiClient.put.mockReturnValue(held.promise);
    await loaded();
    await user.click(save());

    usePreferencesStore.getState().clear();
    held.resolve({ data: { success: true, data: { timezone: 'Europe/Paris' } } });
    await screen.findByText('Settings saved successfully');

    expect(usePreferencesStore.getState().settings).toBeNull();
  });

  it('shows the server message when the save is refused, and no success notice', async () => {
    const user = userEvent.setup();
    apiClient.put.mockRejectedValue({ response: { status: 400, data: { message: 'Unsupported timezone' } } });
    await loaded();
    await user.click(save());

    expect(await screen.findByRole('alert')).toHaveTextContent('Unsupported timezone');
    expect(screen.queryByText('Settings saved successfully')).toBeNull();
    expect(save()).toBeEnabled();
  });

  it('disables the save control while the save is in flight', async () => {
    const user = userEvent.setup();
    apiClient.put.mockReturnValue(new Promise(() => undefined));
    await loaded();
    await user.click(save());

    expect(await screen.findByRole('button', { name: 'Saving...' })).toBeDisabled();
  });
});
