// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// The shared legend and tooltip treatment (HAP-4276). The charts that use it are tested in
// src/tests/chart-text.test.tsx.

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ChartLegendItem, ChartTooltipContent, chartLegendProps } from './chartText';

const linesOf = (container: Element) =>
  [...container.firstElementChild!.children].map((child) => child.textContent);
const markerColours = (container: Element) =>
  [...container.querySelectorAll<HTMLElement>('[data-chart-marker]')].map((marker) => marker.style.backgroundColor);

describe('chart legend', () => {
  it('draws a Recharts legend label in the primary text colour', () => {
    render(<>{chartLegendProps.formatter('Compute')}</>);
    expect(screen.getByText('Compute')).toHaveClass('text-[var(--hh-text-primary)]');
  });

  it('puts the series colour on a hidden-from-readers marker, not on the label', () => {
    const { container } = render(<ChartLegendItem color="rgb(1, 2, 3)">Staging</ChartLegendItem>);
    const label = screen.getByText('Staging');

    expect(label).toHaveClass('text-[var(--hh-text-primary)]');
    expect(label.style.color).toBe('');
    expect(markerColours(container)).toEqual(['rgb(1, 2, 3)']);
    expect(container.querySelector('[data-chart-marker]')).toHaveAttribute('aria-hidden', 'true');
  });
});

describe('ChartTooltipContent', () => {
  const series = [{ name: 'Cost', value: 5, color: 'rgb(1, 2, 3)', payload: {} }];

  it.each([
    ['inactive', { active: false, payload: series }],
    ['without entries', { active: true, payload: [] }],
  ])('renders nothing when %s', (_, props) => {
    const { container } = render(<ChartTooltipContent {...props} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the label, then "name : value" with the unit for each entry', () => {
    const { container } = render(
      <ChartTooltipContent active label="Jan" payload={[{ name: 'Disk', value: 7, unit: '%' }]} />,
    );
    expect(linesOf(container)).toEqual(['Jan', 'Disk : 7%']);
  });

  it('formats with the tooltip formatter, including a renamed [value, name] pair', () => {
    const { container } = render(
      <ChartTooltipContent active payload={series} formatter={(value) => [`$${value}`, 'Spend']} />,
    );
    expect(linesOf(container)).toEqual(['Spend : $5']);
  });

  it("prefers a series' own formatter to the tooltip's", () => {
    const { container } = render(
      <ChartTooltipContent
        active
        payload={[{ name: 'Cost', value: 5, formatter: (value) => `${value} EUR` }]}
        formatter={(value) => `$${value}`}
      />,
    );
    expect(linesOf(container)).toEqual(['Cost : 5 EUR']);
  });

  it('takes the marker from markColor, else the data row fill, else the series colour', () => {
    const payload = [
      { name: 'row', value: 1, color: 'rgb(1, 1, 1)', payload: { fill: 'rgb(2, 2, 2)' } },
      { name: 'series', value: 1, color: 'rgb(3, 3, 3)', payload: {} },
    ];
    const { container, rerender } = render(<ChartTooltipContent active payload={payload} />);
    expect(markerColours(container)).toEqual(['rgb(2, 2, 2)', 'rgb(3, 3, 3)']);

    rerender(<ChartTooltipContent active payload={payload} markColor={() => 'rgb(4, 4, 4)'} />);
    expect(markerColours(container)).toEqual(['rgb(4, 4, 4)', 'rgb(4, 4, 4)']);
  });

  it('builds the title, entry text and extra lines from the data row when asked to', () => {
    const { container } = render(
      <ChartTooltipContent
        active
        label="ignored"
        payload={[{ name: 'count', value: 3, payload: { env: 'test' } }]}
        heading={(row) => row.env}
        line={(entry) => `Count: ${entry.value}`}
        details={(row) => <div>Environment: {row.env}</div>}
      />,
    );
    expect(linesOf(container)).toEqual(['test', 'Count: 3', 'Environment: test']);
  });
});
