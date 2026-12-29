// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * The one legend treatment and the one tooltip treatment of the charts. Series colours are too faint as text on the
 * card surfaces, so text is drawn in --hh-text-primary and the series colour stays on a marker.
 *
 * Recharts finds `<Legend>` and `<Tooltip>` by component type, so these are props and content for the real elements,
 * not wrappers around them. Nothing here imports recharts.
 *
 * `<p>` and headings take their own colour from the design system's element defaults, so text here is in `div` and
 * `span` elements, and `heading`, `line` and `details` must return the same.
 */

import React from 'react';
import { cn } from '@/lib/utils';

export const CHART_TEXT = 'text-[var(--hh-text-primary)]';

/** Spread onto a Recharts `<Legend>`; Recharts keeps the series colour on the legend icon. */
export const chartLegendProps = {
  formatter: (value: React.ReactNode) => <span className={CHART_TEXT}>{value}</span>,
};

const Marker: React.FC<{ color?: string; className?: string }> = ({ color, className }) => (
  <span
    aria-hidden="true"
    data-chart-marker=""
    className={cn('inline-block h-3 w-3 shrink-0 rounded-full', className)}
    style={color ? { backgroundColor: color } : undefined}
  />
);

/** An entry of a hand-made legend. The swatch is either a colour value or a swatch class. */
export const ChartLegendItem: React.FC<{ color?: string; swatchClassName?: string; children: React.ReactNode }> = ({
  color,
  swatchClassName,
  children,
}) => (
  <div className="flex items-center gap-2">
    <Marker color={color} className={swatchClassName} />
    <span className={CHART_TEXT}>{children}</span>
  </div>
);

/** What Recharts puts in a tooltip payload, as far as the content reads it. */
export interface ChartTooltipEntry {
  name?: React.ReactNode;
  value?: any;
  unit?: React.ReactNode;
  color?: string;
  formatter?: ChartTooltipFormatter;
  /** The data row; for a pie slice or treemap tile it carries the `fill` the mark is drawn with. */
  payload?: any;
}

type ChartTooltipFormatter = (
  value: any,
  name: any,
  entry: ChartTooltipEntry,
  index: number,
  payload: ChartTooltipEntry[]
) => React.ReactNode | [React.ReactNode, React.ReactNode];

export interface ChartTooltipContentProps {
  // Set by `<Tooltip>`, which overrides anything given on the content element.
  active?: boolean;
  payload?: ChartTooltipEntry[];
  label?: React.ReactNode;
  formatter?: ChartTooltipFormatter;
  separator?: string;
  /** Title in place of the axis label, from the first entry's data row. */
  heading?: (data: any) => React.ReactNode;
  /** An entry's text in place of "name : value". */
  line?: (entry: ChartTooltipEntry) => React.ReactNode;
  /** Extra lines under the entries, from the first entry's data row. */
  details?: (data: any) => React.ReactNode;
  /** Mark colour, where it is neither the data row's `fill` nor the series colour. */
  markColor?: (data: any) => string | undefined;
}

/** For `<Tooltip content={<ChartTooltipContent />}>`. */
export const ChartTooltipContent: React.FC<ChartTooltipContentProps> = ({
  active,
  payload,
  label,
  formatter,
  separator = ' : ',
  heading,
  line,
  details,
  markColor,
}) => {
  if (!active || !payload?.length) return null;

  const data = payload[0].payload;
  const title = heading ? heading(data) : label;

  const nameAndValue = (entry: ChartTooltipEntry, index: number) => {
    let { name, value } = entry;
    const format = entry.formatter ?? formatter;
    if (format && value != null && name != null) {
      const formatted = format(value, name, entry, index, payload);
      if (Array.isArray(formatted)) [value, name] = formatted;
      else value = formatted;
    }
    return (
      <>
        {name != null && (
          <>
            {name}
            {separator}
          </>
        )}
        {value}
        {entry.unit}
      </>
    );
  };

  return (
    <div
      className={`whitespace-nowrap rounded-lg border border-border bg-[var(--hh-surface-fill)] p-3 text-xs shadow-md ${CHART_TEXT}`}
    >
      {title != null && title !== '' && <div className="mb-1 text-sm font-semibold">{title}</div>}
      {payload.map((entry, index) => (
        <div key={index} className="flex items-center gap-2 py-0.5">
          {/* The ring keeps a white treemap tile's marker visible. */}
          <Marker
            color={markColor?.(entry.payload) ?? entry.payload?.fill ?? entry.color}
            className="h-2.5 w-2.5 ring-1 ring-[var(--hh-border)]"
          />
          <span>{line ? line(entry) : nameAndValue(entry, index)}</span>
        </div>
      ))}
      {details?.(data)}
    </div>
  );
};
