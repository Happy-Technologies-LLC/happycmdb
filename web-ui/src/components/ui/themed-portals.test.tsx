// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { ThemeProvider, useTheme, type Theme } from '@/contexts/ThemeContext';
import { Select, SelectContent, SelectItem, SelectTrigger } from './select';

// Radix Select positions and scrolls with browser APIs jsdom lacks.
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

const ID = 'portalled';

const openSelect = () => (
  <Select open>
    <SelectTrigger>pick</SelectTrigger>
    <SelectContent data-testid={ID}>
      <SelectItem value="a">A</SelectItem>
    </SelectContent>
  </Select>
);

let setTheme: (theme: Theme) => void = () => undefined;
function Controls() {
  setTheme = useTheme().setTheme;
  return null;
}

const themedAncestor = (theme: Theme) => screen.getByTestId(ID).closest(`.hh-theme[data-theme='${theme}']`);
const staleAncestor = (theme: Theme) => screen.getByTestId(ID).closest(`[data-theme='${theme}']`);

describe('portalled components/ui primitives render in the active theme', () => {
  it('Select content sits under the dark theme scope and follows a toggle both ways', () => {
    localStorage.setItem('hh-theme', 'dark');
    render(
      <ThemeProvider>
        <Controls />
        {openSelect()}
      </ThemeProvider>,
    );
    expect(themedAncestor('dark')).not.toBeNull();

    act(() => setTheme('light'));
    expect(themedAncestor('light')).not.toBeNull();
    expect(staleAncestor('dark')).toBeNull();

    act(() => setTheme('dark'));
    expect(themedAncestor('dark')).not.toBeNull();
    expect(staleAncestor('light')).toBeNull();
  });

  it('removes the portal container when the provider unmounts', () => {
    const { unmount } = render(<ThemeProvider>{null}</ThemeProvider>);
    unmount();
    expect(document.querySelectorAll('.hh-theme')).toHaveLength(0);
  });

  it('still renders without a ThemeProvider, in the document body', () => {
    render(openSelect());
    expect(screen.getByTestId(ID)).toBeInTheDocument();
    expect(screen.getByTestId(ID).closest('.hh-theme')).toBeNull();
  });
});
