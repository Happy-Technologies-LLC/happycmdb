// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import type React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act, within, type RenderResult } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider, useAuth } from './AuthContext';
import * as api from '@services/api';
import { mockApiHandlers } from '@/tests/mocks/handlers';
import { removeToken, setToken } from '../utils/token';
import { usePreferencesStore } from '../stores/usePreferencesStore';
import type { User } from '../types';

// Mock the api module
vi.mock('@services/api', () => ({
  apiClient: { get: vi.fn() },
  api: {
    login: vi.fn(),
    getCurrentUser: vi.fn(),
    logout: vi.fn(),
    refresh: vi.fn(),
  },
}));

// `Promise.withResolvers` exists at runtime (Node 22+, used by vitest here) but this
// project's tsconfig `lib` predates ES2024, so TS does not know about it yet.
interface PromiseResolvers<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}
declare global {
  interface PromiseConstructor {
    withResolvers<T>(): PromiseResolvers<T>;
  }
}

// Builds a syntactically valid JWT-shaped string; the server always signs iat and exp.
const jwtShaped = (iat: number, exp: number): string => {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = btoa(JSON.stringify({ id: 'user-1', jti: crypto.randomUUID(), iat, exp }));
  return `${header}.${payload}.mock-signature`;
};
// A token issued now (by this clock) that lives for expiresInSeconds.
const createToken = (expiresInSeconds: number): string => {
  const now = Math.floor(Date.now() / 1000);
  return jwtShaped(now, now + expiresInSeconds);
};

const user = mockApiHandlers.getCurrentUser.success as unknown as User;

// Renders a minimal consumer so we can observe the auth state AuthProvider exposes.
const AuthProbe: React.FC = () => {
  const { isAuthenticated, isLoading, token, logout } = useAuth();
  return (
    <div>
      <span data-testid="isAuthenticated">{String(isAuthenticated)}</span>
      <span data-testid="isLoading">{String(isLoading)}</span>
      <span data-testid="token">{token ?? ''}</span>
      <button onClick={() => void logout()}>logout</button>
    </div>
  );
};

const renderAuthProbe = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <AuthProvider>
          <AuthProbe />
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );

/** api.refresh as the real one behaves: the refresh cookie buys a new in-memory access token. */
const refreshIssues = (...tokens: string[]) => {
  for (const token of tokens) vi.mocked(api.api.refresh).mockImplementationOnce(async () => { setToken(token); });
};

describe('AuthContext session (HAP-1211 H2: in-memory access token, refresh cookie)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.api.refresh).mockReset();
    removeToken();
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('a reload restores the session from the refresh cookie, never from Web Storage, and drops the legacy copies', async () => {
    localStorage.setItem('auth_token', createToken(3600));
    localStorage.setItem('user', JSON.stringify(user));
    const restored = createToken(3600);
    refreshIssues(restored);
    const { promise: pending, resolve } = Promise.withResolvers<User>();
    vi.mocked(api.api.getCurrentUser).mockReturnValue(pending);

    renderAuthProbe();

    // Not authenticated before the server has confirmed the session.
    expect(screen.getByTestId('isAuthenticated').textContent).toBe('false');
    expect(screen.getByTestId('isLoading').textContent).toBe('true');
    await act(async () => {
      resolve(user);
      await pending;
    });

    await waitFor(() => expect(screen.getByTestId('isAuthenticated').textContent).toBe('true'));
    expect(screen.getByTestId('token').textContent).toBe(restored);
    expect(api.api.refresh).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('auth_token')).toBeNull();
    expect(localStorage.getItem('user')).toBeNull();
  });

  it('a refused refresh (no cookie, expired, past the HAP-1285 7-day cap) leaves the user signed out, once, without /auth/me', async () => {
    vi.mocked(api.api.refresh).mockRejectedValue(Object.assign(new Error('refused'), { response: { status: 401 } }));

    renderAuthProbe();

    await waitFor(() => expect(screen.getByTestId('isLoading').textContent).toBe('false'));
    expect(screen.getByTestId('isAuthenticated').textContent).toBe('false');
    expect(api.api.refresh).toHaveBeenCalledTimes(1);
    expect(api.api.getCurrentUser).not.toHaveBeenCalled();
  });

  it('renews once per token, a minute before its server-issued 15 minutes end, even with the client clock past exp (no refresh loop)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const server = Math.floor(Date.now() / 1000);
    vi.setSystemTime((server + 20 * 60) * 1000); // this browser's clock runs 20 minutes ahead of the server's
    const [first, second] = [0, 840].map((issuedAt) => jwtShaped(server + issuedAt, server + issuedAt + 900));
    refreshIssues(first, second);
    vi.mocked(api.api.getCurrentUser).mockResolvedValue(user);
    const after = async (ms: number) => {
      await act(() => vi.advanceTimersByTimeAsync(ms));
      return [vi.mocked(api.api.refresh).mock.calls.length, screen.getByTestId('token').textContent];
    };

    renderAuthProbe();

    expect(await after(0)).toEqual([1, first]); // the boot restore
    expect(await after(13 * 60_000 + 59_000)).toEqual([1, first]);
    expect(await after(1_000)).toEqual([2, second]); // 14 minutes in: renewed, and the new token exposed
    expect(await after(13 * 60_000)).toEqual([2, second]); // the new token is not renewed at once either
    expect(screen.getByTestId('isAuthenticated').textContent).toBe('true');
  });

  it('(HAP-1688 c) a token whose exp or iat is not a number is renewed no sooner than 30 s, never in a tight loop', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const payload = btoa(JSON.stringify({ id: 'user-1', jti: crypto.randomUUID(), iat: 'soon', exp: 'later' }));
    const malformed = `${btoa(JSON.stringify({ alg: 'HS256' }))}.${payload}.mock-signature`;
    refreshIssues(malformed, createToken(3600));
    vi.mocked(api.api.getCurrentUser).mockResolvedValue(user);
    const after = async (ms: number) => {
      await act(() => vi.advanceTimersByTimeAsync(ms));
      return [vi.mocked(api.api.refresh).mock.calls.length, screen.getByTestId('token').textContent === malformed];
    };

    renderAuthProbe();

    expect(await after(0)).toEqual([1, true]); // the boot restore
    expect(await after(29_000)).toEqual([1, true]);
    expect(await after(1_000)).toEqual([2, false]); // 30 s after the token arrived: MIN_RENEW_MS
  });

  it('logout in one tab signs the other tabs out (BroadcastChannel)', async () => {
    refreshIssues(createToken(3600), createToken(3600));
    vi.mocked(api.api.getCurrentUser).mockResolvedValue(user);
    vi.mocked(api.api.logout).mockResolvedValue(undefined);
    const tabA = renderAuthProbe();
    const tabB = renderAuthProbe();
    const signedIn = (tab: RenderResult) => within(tab.container).getByTestId('isAuthenticated').textContent;
    await waitFor(() => expect([signedIn(tabA), signedIn(tabB)]).toEqual(['true', 'true']));

    await act(async () => within(tabA.container).getByText('logout').click());

    await waitFor(() => expect(signedIn(tabB)).toBe('false'));
    expect(api.api.logout).toHaveBeenCalledTimes(1);
  });
});

describe('AuthContext preferences (HAP-4196)', () => {
  const answer = (settings: object) => ({ data: { success: true, data: settings } });
  const held = () => Promise.withResolvers<unknown>();
  const settings = () => usePreferencesStore.getState().settings;

  const Probe: React.FC = () => {
    const { isAuthenticated, login, logout } = useAuth();
    const { pathname, search } = useLocation();
    return (
      <div>
        <span data-testid="isAuthenticated">{String(isAuthenticated)}</span>
        <span data-testid="path">{pathname + search}</span>
        <button onClick={() => void login({ username: 'b', password: 'fake-password' })}>login</button>
        <button onClick={() => void logout()}>logout</button>
      </div>
    );
  };
  const renderAt = (path: string) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={[path]}>
          <AuthProvider>
            <Probe />
          </AuthProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );
  const signedIn = () => screen.getByTestId('isAuthenticated').textContent;
  const click = (name: string) => act(async () => screen.getByText(name).click());

  beforeEach(() => {
    vi.clearAllMocks();
    removeToken();
    usePreferencesStore.getState().clear();
    vi.mocked(api.api.refresh).mockReset().mockImplementation(async () => { setToken(createToken(3600)); });
    vi.mocked(api.api.getCurrentUser).mockResolvedValue(user);
    vi.mocked(api.api.login).mockResolvedValue({ access_token: createToken(3600) } as never);
    vi.mocked(api.api.logout).mockResolvedValue(undefined);
  });

  it('a restored session is published before its preferences answer, stays on its page, and then holds them', async () => {
    const read = held();
    vi.mocked(api.apiClient.get).mockReturnValue(read.promise as never);
    renderAt('/cis');

    await waitFor(() => expect(signedIn()).toBe('true'));
    expect(api.apiClient.get).toHaveBeenCalledExactlyOnceWith('/settings');
    expect(settings()).toBeNull();

    await act(async () => read.resolve(answer({ defaultPage: '/jobs', timezone: 'Europe/Paris' })));

    expect(settings()).toEqual({ defaultPage: '/jobs', timezone: 'Europe/Paris' });
    expect(screen.getByTestId('path').textContent).toBe('/cis');
  });

  it('a save that lands while the read is in flight is not overwritten by the older answer', async () => {
    const read = held();
    vi.mocked(api.apiClient.get).mockReturnValue(read.promise as never);
    renderAt('/');
    await waitFor(() => expect(api.apiClient.get).toHaveBeenCalledTimes(1));

    act(() => {
      const store = usePreferencesStore.getState();
      store.save({ timezone: 'Asia/Tokyo' }, store.session);
    });
    await act(async () => read.resolve(answer({ timezone: 'Europe/Paris' })));

    expect(settings()).toEqual({ timezone: 'Asia/Tokyo' });
  });

  it('signing out clears the preferences', async () => {
    vi.mocked(api.apiClient.get).mockResolvedValue(answer({ timezone: 'Europe/Paris' }));
    renderAt('/');
    await waitFor(() => expect(settings()).toEqual({ timezone: 'Europe/Paris' }));

    await click('logout');

    expect(settings()).toBeNull();
  });

  it('a sign-in over a session drops its preferences, even when the new read fails', async () => {
    vi.mocked(api.apiClient.get).mockResolvedValueOnce(answer({ timezone: 'Europe/Paris' }));
    renderAt('/');
    await waitFor(() => expect(settings()).toEqual({ timezone: 'Europe/Paris' }));

    vi.mocked(api.apiClient.get).mockRejectedValue(new Error('offline'));
    await click('login');

    expect(signedIn()).toBe('true');
    expect(settings()).toBeNull();
  });

  it('a read answered after sign-out is discarded', async () => {
    const read = held();
    vi.mocked(api.apiClient.get).mockReturnValue(read.promise as never);
    renderAt('/');
    await waitFor(() => expect(api.apiClient.get).toHaveBeenCalledTimes(1));

    await click('logout');
    await act(async () => read.resolve(answer({ timezone: 'Europe/Paris' })));

    expect(settings()).toBeNull();
  });

  it('a late answer for an earlier user does not replace the next user\'s preferences', async () => {
    const first = held();
    vi.mocked(api.apiClient.get)
      .mockReturnValueOnce(first.promise as never)
      .mockResolvedValue(answer({ timezone: 'Asia/Tokyo' }));
    renderAt('/');
    await waitFor(() => expect(api.apiClient.get).toHaveBeenCalledTimes(1));

    await click('logout');
    await click('login');
    expect(settings()).toEqual({ timezone: 'Asia/Tokyo' });
    await act(async () => first.resolve(answer({ timezone: 'Europe/Paris' })));

    expect(settings()).toEqual({ timezone: 'Asia/Tokyo' });
  });

  it('a logout heard from another tab while the sign-in read is in flight publishes nothing and stays on /login', async () => {
    vi.mocked(api.api.refresh).mockReset().mockRejectedValue(new Error('no session'));
    const read = held();
    vi.mocked(api.apiClient.get).mockReturnValue(read.promise as never);
    renderAt('/login');
    await click('login');
    await waitFor(() => expect(api.apiClient.get).toHaveBeenCalledTimes(1));

    const otherTab = new BroadcastChannel('cmdb-auth');
    const delivered = new BroadcastChannel('cmdb-auth');
    try {
      const heard = new Promise<void>((resolve) => { delivered.onmessage = () => resolve(); });
      otherTab.postMessage('logout');
      await act(() => heard);
      await act(async () => read.resolve(answer({ defaultPage: '/jobs' })));

      expect(signedIn()).toBe('false');
      expect(screen.getByTestId('path').textContent).toBe('/login');
      expect(settings()).toBeNull();
    } finally {
      otherTab.close();
      delivered.close();
    }
  });
});
