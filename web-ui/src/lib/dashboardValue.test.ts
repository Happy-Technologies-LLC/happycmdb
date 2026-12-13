// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { EMPTY_VALUE, formatUnitCurrency } from './dashboardValue';

describe('formatUnitCurrency', () => {
  it.each([
    [0.42, '$0.42'],
    [1.87, '$1.87'],
    [0.09, '$0.09'],
    [99.5, '$99.50'],
    [-0.42, '$-0.42'],
  ])('keeps cents under one hundred dollars: %s -> %s', (value, expected) => {
    expect(formatUnitCurrency(value)).toBe(expected);
  });

  it.each([
    [100, '$100'],
    [120, '$120'],
    [1500, '$2K'],
    [2500000, '$2.5M'],
  ])('uses formatCurrency from one hundred dollars up: %s -> %s', (value, expected) => {
    expect(formatUnitCurrency(value)).toBe(expected);
  });

  it('is empty, never $0.00, for an unknown value', () => {
    expect(formatUnitCurrency(null)).toBe(EMPTY_VALUE);
    expect(formatUnitCurrency(undefined)).toBe(EMPTY_VALUE);
    expect(formatUnitCurrency(Number.NaN)).toBe(EMPTY_VALUE);
  });
});
