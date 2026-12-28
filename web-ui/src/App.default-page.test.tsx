// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-4196: the stored default page opens after an interactive sign-in, through the real routes. The real App in the
// providers main.tsx gives it; only the server is played, by the axios adapter.
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { removeToken } from './utils/token';

const jwtLike = () => {
  const now = Math.floor(Date.now() / 1000);
  return [btoa(JSON.stringify({ alg: 'HS256' })), btoa(JSON.stringify({ iat: now, exp: now + 900 })), 'sig'].join('.');
};

/** What the server holds: whether the browser has a refresh cookie, and the answer to the settings read. */
let server: { cookie: boolean; settings: Record<string, unknown> | 'fails' };
let requested: string[];

axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
  const url = String(config.url);
  requested.push(url);
  const reply = (status: number, data: unknown) => {
    const response = { data, status, statusText: '', headers: {}, config, request: {} };
    if (status < 400) return response;
    throw new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', config, {}, response);
  };
  const session = () => reply(200, { success: true, data: { _accessToken: jwtLike(), _expiresIn: 900 } });
  if (url.endsWith('/auth/login')) return session();
  if (url.endsWith('/auth/refresh')) return server.cookie ? session() : reply(401, { success: false });
  if (url.endsWith('/auth/me')) {
    return reply(200, { success: true, data: { _userId: 'u-1', _username: 'alice', _role: 'operator' } });
  }
  if (url === '/settings') {
    return server.settings === 'fails'
      ? reply(500, { success: false, message: 'Internal error' })
      : reply(200, { success: true, data: server.settings });
  }
  // Every other read the landing page makes: this test is about where the user lands, not what the page shows.
  return reply(404, { success: false, message: 'Not found' });
};
// Dynamic on purpose: axios.create copies defaults, so the clients must be created after the adapter is set.
const { default: App } = await import('./App');
const { AuthProvider } = await import('./contexts/AuthContext');
const { ThemeProvider } = await import('@contexts/ThemeContext');

function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="location">{pathname + search}</output>;
}
const location = () => screen.getByTestId('location').textContent;

const open = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AuthProvider>
          <ThemeProvider>
            <App />
            <Where />
          </ThemeProvider>
        </AuthProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );

const signIn = async () => {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText(/username/i), 'alice');
  await user.type(screen.getByPlaceholderText(/enter your password/i), 'fake-Password1!');
  await user.click(screen.getByRole('button', { name: /sign in/i }));
  await waitFor(() => expect(screen.queryByRole('button', { name: /sign in/i })).toBeNull());
};

beforeEach(() => {
  server = { cookie: false, settings: {} };
  requested = [];
  removeToken();
});

describe('the default page after sign-in', () => {
  it.each(['/cis', '/?view=graph', '/discovery', '/jobs', '/'])('opens the stored %s', async (defaultPage) => {
    server.settings = { defaultPage };
    open('/login');

    await signIn();

    expect(location()).toBe(defaultPage);
    expect(requested).toContain('/settings');
  });

  it.each([
    ['the old /dashboard value', { defaultPage: '/dashboard' }],
    ['a route that is not offered', { defaultPage: '/settings' }],
    ['another origin', { defaultPage: '//example.test/' }],
    ['a value that is not a string', { defaultPage: ['/jobs'] }],
    ['nothing stored', {}],
    ['a settings read that fails', 'fails' as const],
  ])('opens / with %s, and the user is signed in', async (_name, settings) => {
    server.settings = settings;
    open('/login');

    await signIn();

    expect(location()).toBe('/');
    expect(requested).toContain('/settings');
  });

  it('leaves a restored session on the page it was opened at', async () => {
    server = { cookie: true, settings: { defaultPage: '/jobs' } };
    open('/cis');

    await waitFor(() => expect(requested).toContain('/settings'));
    await waitFor(() => expect(screen.queryByRole('button', { name: /sign in/i })).toBeNull());

    expect(location()).toBe('/cis');
  });
});
