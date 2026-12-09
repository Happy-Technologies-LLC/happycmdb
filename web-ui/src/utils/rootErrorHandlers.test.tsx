// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-1280 item 3: React 19 root error handlers log only the error class, never message, stack or component stack.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { rootErrorOptions } from './rootErrorHandlers';

type ActGlobal = typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

// Built at runtime from neutral parts so no fixture looks like a real value.
const MARK = ['h1280', 'root', 'mark'].join('-');
const COMPONENT = 'LeakyComponentName';
const CAUGHT = ['[ERROR] React render error caught by an error boundary', { errorClass: 'Error' }];
const UNCAUGHT = ['[ERROR] React render error not caught by an error boundary', { errorClass: 'Error' }];

// Every console method, so a raw error printed through any of them is seen.
const CONSOLE = Object.keys(console).filter((m) => typeof console[m as keyof Console] === 'function') as 'log'[];
let spies: MockInstance[];
let container: HTMLElement;
let root: Root | undefined;
let previousActEnvironment: boolean | undefined;

beforeEach(() => {
  previousActEnvironment = (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = true;
  spies = CONSOLE.map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  const seen = inspect(spies.map((s) => s.mock.calls), { depth: null, maxArrayLength: null, maxStringLength: null });
  if (root) {
    if ((globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT) act(() => root!.unmount());
    else root.unmount();
    root = undefined;
  }
  container.remove();
  (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  vi.restoreAllMocks();
  expect(seen).not.toContain(MARK);
  expect(seen).not.toContain(COMPONENT);
  expect(seen).not.toMatch(/\bat \S+ \(|\bat \S+:\d+:\d+/);
});

const calls = () => spies.flatMap((s) => s.mock.calls);

class Boundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <p>fallback-shown</p> : this.props.children;
  }
}

function mount(element: React.ReactElement): void {
  root = createRoot(container, rootErrorOptions);
  act(() => {
    root!.render(element);
  });
}

// Inside act, React 19 bypasses onUncaughtError and rethrows from act (logUncaughtError pushes to thrownErrors), so an
// uncaught error is mounted outside act, as a browser does, and awaited until the handler has logged it.
async function mountUncaught(element: React.ReactElement): Promise<void> {
  (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = false;
  root = createRoot(container, rootErrorOptions);
  root.render(element);
  await vi.waitFor(() => expect(calls().length).toBeGreaterThan(0));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

function throwing(value: () => unknown): React.ComponentType {
  const LeakyComponentName = (): React.ReactElement => {
    throw value();
  };
  return LeakyComponentName;
}

class SecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretError';
  }
}

describe('root error handlers (HAP-1280 item 3)', () => {
  it('AC1: logs one class-only line for a render error caught by an error boundary', () => {
    const Thrower = throwing(() => new Error(MARK));
    mount(<Boundary><Thrower /></Boundary>);

    expect(container.textContent).toBe('fallback-shown');
    expect(calls()).toEqual([CAUGHT]);
  });

  it('AC2: logs one class-only line for a render error with no boundary', async () => {
    const Thrower = throwing(() => new Error(MARK));
    await mountUncaught(<Thrower />);

    expect(calls()).toEqual([UNCAUGHT]);
  });

  it.each<[string, () => unknown, string]>([
    ['a custom error class', () => new SecretError(MARK), 'SecretError'],
    ['an error renamed to the marker', () => Object.assign(new Error(MARK), { name: MARK }), 'NonError'],
    ['a thrown string', () => MARK, 'NonError'],
    ['a thrown plain object', () => ({ name: 'Error', message: MARK, stack: `at ${MARK}` }), 'NonError'],
  ])('AC3: logs only the sanitized class for %s', async (_, value, errorClass) => {
    const Thrower = throwing(value);
    await mountUncaught(<Thrower />);

    expect(calls()).toEqual([[UNCAUGHT[0], { errorClass }]]);
  });

  it.each<[string, () => unknown, string]>([
    ['a custom error class', () => new SecretError(MARK), 'SecretError'],
    ['a thrown string', () => MARK, 'NonError'],
  ])('AC3: logs only the sanitized class for %s caught by a boundary', (_, value, errorClass) => {
    const Thrower = throwing(value);
    mount(<Boundary><Thrower /></Boundary>);

    expect(calls()).toEqual([[CAUGHT[0], { errorClass }]]);
  });
});
