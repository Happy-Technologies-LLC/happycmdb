// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import React, { useState } from 'react';
import { Icon } from '@happy-technologies/design-system';
import { Label } from './label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from './select';
import { Input } from './input';

interface CronBuilderProps {
  value?: string;
  onChange: (cronExpression: string) => void;
}

interface Schedule {
  frequency: string;
  time: string;
  dayOfWeek: string;
  dayOfMonth: string;
}

// The five shapes the controls build; any other stored expression is summarized as itself.
const EXPRESSIBLE = /^(\* \* \* \* \*|\d+ (\* \* \* \*|\d+ (\* \* (\*|[0-6])|\d+ \* \*)))$/;

/** What is still to be filled in before the controls make an expression. */
function missingPart({ frequency, time, dayOfMonth }: Schedule): string | undefined {
  if (frequency !== 'minute' && time === '') return 'Choose a time';
  if (frequency === 'monthly' && dayOfMonth === '') return 'Choose a day of the month';
  return undefined;
}

/** What the controls show for a stored expression; one they cannot express leaves the defaults. */
function parseCron(value: string): Schedule {
  const defaults: Schedule = { frequency: 'daily', time: '09:00', dayOfWeek: '1', dayOfMonth: '1' };
  const parts = value.split(' ');
  if (parts.length !== 5) return defaults;
  const [min, hour, day, , weekday] = parts;
  const time = `${hour.padStart(2, '0')}:${min.padStart(2, '0')}`;

  if (min === '*' && hour === '*') return { ...defaults, frequency: 'minute' };
  if (hour === '*') return { ...defaults, frequency: 'hourly', time: `00:${min}` };
  if (day !== '*') return { ...defaults, frequency: 'monthly', time, dayOfMonth: day };
  if (weekday !== '*') return { ...defaults, frequency: 'weekly', time, dayOfWeek: weekday };
  return { ...defaults, time };
}

function buildCron({ frequency, time, dayOfWeek, dayOfMonth }: Schedule): string {
  const [hours, minutes] = time.split(':');

  switch (frequency) {
    case 'hourly':
      return `${minutes} * * * *`;
    case 'daily':
      return `${minutes} ${hours} * * *`;
    case 'weekly':
      return `${minutes} ${hours} * * ${dayOfWeek}`;
    case 'monthly':
      return `${minutes} ${hours} ${dayOfMonth} * *`;
    default:
      return '* * * * *';
  }
}

export const CronBuilder: React.FC<CronBuilderProps> = ({ value = '0 9 * * *', onChange }) => {
  const [schedule, setSchedule] = useState(() => parseCron(value));
  const { frequency, time, dayOfWeek, dayOfMonth } = schedule;

  // HAP-4186: `onChange` runs only from the controls, so showing a stored expression never rewrites it,
  // and only once they make a whole expression.
  const change = (patch: Partial<Schedule>) => {
    const next = { ...schedule, ...patch };
    setSchedule(next);
    if (!missingPart(next)) onChange(buildCron(next));
  };

  const getDescription = () => {
    const missing = missingPart(schedule);
    if (missing) return missing;
    if (!EXPRESSIBLE.test(value)) return value;

    const [hours, minutes] = time.split(':');
    const timeStr = `${hours}:${minutes}`;
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

    switch (frequency) {
      case 'minute':
        return 'Every minute';
      case 'hourly':
        return `Every hour at ${minutes} minutes past`;
      case 'daily':
        return `Every day at ${timeStr}`;
      case 'weekly':
        return `Every ${days[parseInt(dayOfWeek)]} at ${timeStr}`;
      case 'monthly':
        return `Day ${dayOfMonth} of every month at ${timeStr}`;
      default:
        return '';
    }
  };

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="frequency">How often should this run?</Label>
        <Select value={frequency} onValueChange={(next) => change({ frequency: next })}>
          <SelectTrigger id="frequency">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="minute">Every minute</SelectItem>
            <SelectItem value="hourly">Every hour</SelectItem>
            <SelectItem value="daily">Every day</SelectItem>
            <SelectItem value="weekly">Every week</SelectItem>
            <SelectItem value="monthly">Every month</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {frequency !== 'minute' && (
        <div className="space-y-2">
          <Label htmlFor="time">At what time?</Label>
          {/* `required` makes a form refuse a cleared control. Only a cleared one: a control also shows
              blank for a stored value it cannot hold, and that expression must still save untouched. */}
          <Input
            id="time"
            type="time"
            required={time === ''}
            value={time}
            onChange={(e) => change({ time: e.target.value })}
          />
        </div>
      )}

      {frequency === 'weekly' && (
        <div className="space-y-2">
          <Label htmlFor="day-of-week">On which day?</Label>
          <Select value={dayOfWeek} onValueChange={(next) => change({ dayOfWeek: next })}>
            <SelectTrigger id="day-of-week">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="0">Sunday</SelectItem>
              <SelectItem value="1">Monday</SelectItem>
              <SelectItem value="2">Tuesday</SelectItem>
              <SelectItem value="3">Wednesday</SelectItem>
              <SelectItem value="4">Thursday</SelectItem>
              <SelectItem value="5">Friday</SelectItem>
              <SelectItem value="6">Saturday</SelectItem>
            </SelectContent>
          </Select>
        </div>
      )}

      {frequency === 'monthly' && (
        <div className="space-y-2">
          <Label htmlFor="day-of-month">On which day of the month?</Label>
          <Input
            id="day-of-month"
            type="number"
            min="1"
            max="31"
            required={dayOfMonth === ''}
            value={dayOfMonth}
            onChange={(e) => change({ dayOfMonth: e.target.value })}
          />
        </div>
      )}

      <div className="bg-muted rounded-lg p-4 border">
        <div className="flex items-center gap-2 mb-2">
          <Icon name="clock" size={16} className="text-muted-foreground" />
          <span className="text-sm font-semibold">Schedule Summary</span>
        </div>

        <div className="bg-background rounded-md p-3 border">
          <div className="text-base font-medium text-foreground">
            {getDescription()}
          </div>
        </div>
      </div>
    </div>
  );
};

export default CronBuilder;
