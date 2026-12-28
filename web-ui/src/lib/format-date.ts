// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Absolute timestamps in the user's stored time zone and date format (HAP-4196). Each applies on its own; with neither
 * stored, or a value this module does not accept, the screen's own rendering is unchanged.
 */

import { useMemo } from 'react';
import { format } from 'date-fns';
import { usePreferencesStore } from '../stores/usePreferencesStore';

export type DateValue = string | number | Date;

const DATE_FORMATS = new Map<unknown, (year: string, month: string, day: string) => string>([
  ['MM/DD/YYYY', (year, month, day) => `${month}/${day}/${year}`],
  ['DD/MM/YYYY', (year, month, day) => `${day}/${month}/${year}`],
  ['YYYY-MM-DD', (year, month, day) => `${year}-${month}-${day}`],
  ['DD.MM.YYYY', (year, month, day) => `${day}.${month}.${year}`],
]);

/** A calendar day carries no instant, so no zone may move it. */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** A Date whose calendar getters read the UTC fields, so date-fns prints the wall clock it was built from. */
class WallClock extends Date {
  override getFullYear() { return this.getUTCFullYear(); }
  override getMonth() { return this.getUTCMonth(); }
  override getDate() { return this.getUTCDate(); }
  override getDay() { return this.getUTCDay(); }
  override getHours() { return this.getUTCHours(); }
  override getMinutes() { return this.getUTCMinutes(); }
  override getSeconds() { return this.getUTCSeconds(); }
}

function knownZone(zone: unknown): string | undefined {
  if (typeof zone !== 'string' || zone === '') return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

/** What the screen shows of an instant, which the stored date format keeps. */
interface Shown {
  date: boolean;
  time: boolean;
  seconds: boolean;
}

export function createDateFormatter({ timezone, dateFormat }: { timezone?: unknown; dateFormat?: unknown }) {
  const timeZone = knownZone(timezone);
  const order = DATE_FORMATS.get(dateFormat);
  const clock = timeZone || order
    ? new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
    : undefined;

  const wallClock = (instant: Date) => {
    const parts = Object.fromEntries(clock!.formatToParts(instant).map((part) => [part.type, part.value]));
    return parts as Record<'year' | 'month' | 'day' | 'hour' | 'minute' | 'second', string>;
  };

  const render = (
    value: DateValue,
    shown: Shown,
    unchanged: (instant: Date) => string,
    inZone: (instant: Date, zone: string) => string
  ): string => {
    const instant = new Date(value);
    if (!clock || Number.isNaN(instant.getTime())) return unchanged(instant);
    if (typeof value === 'string' && DATE_ONLY.test(value)) {
      if (!order) return unchanged(instant);
      const [year, month, day] = value.split('-') as [string, string, string];
      return order(year, month, day);
    }
    if (!order) return inZone(instant, timeZone!);
    const { year, month, day, hour, minute, second } = wallClock(instant);
    return [
      shown.date ? order(year, month, day) : '',
      shown.time ? `${hour}:${minute}${shown.seconds ? `:${second}` : ''}` : '',
    ].filter(Boolean).join(' ');
  };

  return {
    /** `toLocaleString`. */
    dateTime: (value: DateValue, locales?: string, options?: Intl.DateTimeFormatOptions) => render(
      value,
      { date: true, time: !options || options.hour !== undefined, seconds: !options || options.second !== undefined },
      (instant) => instant.toLocaleString(locales, options),
      (instant, zone) => instant.toLocaleString(locales, { ...options, timeZone: zone })
    ),
    /** `toLocaleDateString`. */
    date: (value: DateValue, locales?: string, options?: Intl.DateTimeFormatOptions) => render(
      value,
      { date: true, time: options?.hour !== undefined, seconds: options?.second !== undefined },
      (instant) => instant.toLocaleDateString(locales, options),
      (instant, zone) => instant.toLocaleDateString(locales, { ...options, timeZone: zone })
    ),
    /** `toLocaleTimeString`. */
    time: (value: DateValue) => render(
      value,
      { date: false, time: true, seconds: true },
      (instant) => instant.toLocaleTimeString(),
      (instant, zone) => instant.toLocaleTimeString(undefined, { timeZone: zone })
    ),
    /** date-fns `format`. */
    pattern: (value: DateValue, pattern: string) => render(
      value,
      { date: /[yMdP]/.test(pattern), time: /[Hhp]/.test(pattern), seconds: /ss|pp/.test(pattern) },
      (instant) => format(instant, pattern),
      (instant) => {
        const { year, month, day, hour, minute, second } = wallClock(instant);
        return format(
          new WallClock(Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second))),
          pattern
        );
      }
    ),
  };
}

export type DateFormatter = ReturnType<typeof createDateFormatter>;

/** The formatter for the signed-in user; the component re-renders when the preferences arrive or change. */
export function useDateFormatter(): DateFormatter {
  const timezone = usePreferencesStore((state) => state.settings?.timezone);
  const dateFormat = usePreferencesStore((state) => state.settings?.dateFormat);
  return useMemo(() => createDateFormatter({ timezone, dateFormat }), [timezone, dateFormat]);
}
