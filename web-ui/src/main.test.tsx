// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-1280 item 3: the real main.tsx hands the class-only root error handlers to createRoot.
import { inspect } from 'node:util';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

// Built at runtime from neutral parts so no fixture looks like a real value.
const MARK = ['h1280', 'main', 'mark'].join('-');

vi.mock('./App', () => ({
  default: function ThrowingApp(): never {
    throw new Error(['h1280', 'main', 'mark'].join('-'));
  },
}));
vi.mock('@contexts/AuthContext', () => ({
  AuthProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@contexts/ThemeContext', () => ({
  ThemeProvider: ({ children }: { children: ReactNode }) => children,
}));

const CONSOLE = Object.keys(console).filter((m) => typeof console[m as keyof Console] === 'function') as 'log'[];
let spies: MockInstance[];

type ActGlobal = typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let previousActEnvironment: boolean | undefined;

beforeEach(() => {
  // A browser mount is not inside act; with the flag set React would warn about the un-acted update.
  previousActEnvironment = (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = false;
  spies = CONSOLE.map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
  document.body.innerHTML = '<div id="root"></div>';
});

afterEach(() => {
  (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('main.tsx (HAP-1280 item 3)', () => {
  it('AC4: an uncaught render error in the mounted app logs only its class', async () => {
    await import('./main');
    const calls = () => spies.flatMap((s) => s.mock.calls);
    await vi.waitFor(() => expect(calls().length).toBeGreaterThan(0));

    // StrictMode may replay a development render: at least one call, every one of this shape.
    for (const call of calls()) {
      expect(call).toEqual(['[ERROR] React render error not caught by an error boundary', { errorClass: 'Error' }]);
    }
    const seen = inspect(calls(), { depth: null, maxArrayLength: null, maxStringLength: null });
    expect(seen).not.toContain(MARK);
    expect(seen).not.toMatch(/\bat \S+ \(|\bat \S+:\d+:\d+/);
  });
});
