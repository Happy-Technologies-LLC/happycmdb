// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-4196: absolute timestamps in the stored zone and date format. Explicit zones keep the expected values
// independent of the machine's own.

import { describe, expect, it } from 'vitest';
import { format } from 'date-fns';
import { createDateFormatter } from './format-date';

const LATE = '2026-03-01T23:30:45Z';
const LONG = {
  year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
} as const;

/** Every method, on one value. */
const all = (dates: ReturnType<typeof createDateFormatter>, value: string | number) => [
  dates.dateTime(value), dates.dateTime(value, 'en-US', LONG), dates.date(value), dates.time(value),
  dates.pattern(value, 'PPpp'),
];
const asToday = (value: string | number) => [
  new Date(value).toLocaleString(), new Date(value).toLocaleString('en-US', LONG), new Date(value).toLocaleDateString(),
  new Date(value).toLocaleTimeString(), format(new Date(value), 'PPpp'),
];

describe('createDateFormatter', () => {
  it.each([
    ['nothing stored', {}],
    ['a zone Intl rejects', { timezone: 'Mars/Olympus_Mons' }],
    ['a format outside the four', { dateFormat: 'D MMM' }],
    ['values that are not strings', { timezone: 3, dateFormat: ['YYYY-MM-DD'] }],
  ])('renders as before with %s', (_name, preferences) => {
    expect(all(createDateFormatter(preferences), LATE)).toEqual(asToday(LATE));
  });

  it.each([
    ['MM/DD/YYYY', '03/02/2026'],
    ['DD/MM/YYYY', '02/03/2026'],
    ['YYYY-MM-DD', '2026-03-02'],
    ['DD.MM.YYYY', '02.03.2026'],
  ])('writes the stored %s with a 24-hour time wherever a time is shown', (dateFormat, date) => {
    const dates = createDateFormatter({ timezone: 'Europe/Paris', dateFormat });

    expect(dates.dateTime(LATE)).toBe(`${date} 00:30:45`);
    expect(dates.dateTime(LATE, 'en-US', LONG)).toBe(`${date} 00:30:45`);
    expect(dates.date(LATE)).toBe(date);
    expect(dates.date(LATE, 'en-US', { year: 'numeric', hour: '2-digit', minute: '2-digit' })).toBe(`${date} 00:30`);
    expect(dates.time(LATE)).toBe('00:30:45');
    expect(dates.pattern(LATE, 'PPpp')).toBe(`${date} 00:30:45`);
    expect(dates.pattern(LATE, 'MMM d, HH:mm')).toBe(`${date} 00:30`);
    expect(dates.pattern(LATE, 'MMM d, yyyy')).toBe(date);
    expect(dates.pattern(LATE, 'h:mm a')).toBe('00:30');
  });

  it('applies the zone alone to the screen\'s own rendering', () => {
    const dates = createDateFormatter({ timezone: 'Asia/Tokyo' });
    const zone = { timeZone: 'Asia/Tokyo' };

    expect(dates.dateTime(LATE, 'en-US', LONG)).toBe('March 2, 2026 at 08:30:45 AM');
    expect(dates.date(LATE)).toBe(new Date(LATE).toLocaleDateString(undefined, zone));
    expect(dates.time(LATE)).toBe(new Date(LATE).toLocaleTimeString(undefined, zone));
    expect(dates.pattern(LATE, 'yyyy-MM-dd HH:mm:ss')).toBe('2026-03-02 08:30:45');
    expect(dates.pattern(Date.parse(LATE), 'PPpp')).toBe('Mar 2, 2026, 8:30:45 AM');
  });

  it('applies the format alone in the browser\'s zone', () => {
    const instant = new Date(LATE);

    expect(createDateFormatter({ dateFormat: 'YYYY-MM-DD' }).dateTime(LATE))
      .toBe(format(instant, 'yyyy-MM-dd HH:mm:ss'));
  });

  it('never shifts a calendar day by the zone', () => {
    const behind = { timezone: 'America/Los_Angeles' };

    expect(createDateFormatter({ ...behind, dateFormat: 'DD.MM.YYYY' }).date('2026-03-01')).toBe('01.03.2026');
    expect(createDateFormatter({ ...behind, dateFormat: 'DD.MM.YYYY' }).dateTime('2026-03-01')).toBe('01.03.2026');
    expect(createDateFormatter(behind).date('2026-03-01')).toBe(new Date('2026-03-01').toLocaleDateString());
  });

  it('renders an unreadable value as before', () => {
    const dates = createDateFormatter({ timezone: 'Europe/Paris', dateFormat: 'YYYY-MM-DD' });

    expect(dates.dateTime('not a date')).toBe('Invalid Date');
    expect(() => dates.pattern('not a date', 'PPpp')).toThrow(RangeError);
  });
});
