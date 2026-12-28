// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * General settings component
 * Language, timezone, and date format preferences
 */

import React, { useEffect, useState } from 'react';
import { Banner, Button, SectionHeading, Select } from '@happy-technologies/design-system';
import { apiClient } from '../../services/api';
import { DEFAULT_PAGES, parsePreferences, usePreferencesStore, type GeneralPreferences } from '../../stores/usePreferencesStore';

type Field = 'timezone' | 'dateFormat' | 'defaultPage';

/** Shown when no zone or format is stored; never sent to the server. */
const BROWSER_DEFAULT = 'browser-default';

const timezones = [
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Toronto',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Asia/Tokyo',
  'Asia/Shanghai',
  'Asia/Singapore',
  'Australia/Sydney',
  'UTC',
];
const dateFormats = ['MM/DD/YYYY', 'DD/MM/YYYY', 'YYYY-MM-DD', 'DD.MM.YYYY'];

// English is the only translation the app ships, so a stored es/fr/de/ja/zh shows as English.
const languageOptions = [{ value: 'en', label: 'English' }];
const defaultPageOptions = [
  { value: '/', label: 'Dashboard' },
  { value: '/cis', label: 'Configuration Items' },
  { value: '/?view=graph', label: 'Estate graph' },
  { value: '/discovery', label: 'Discovery' },
  { value: '/jobs', label: 'Jobs' },
];

const storedText = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined);

/** Browser default, the listed values, and a stored value that is not listed, so it shows and survives a save. */
const optionalOptions = (listed: string[], stored: unknown) => {
  const current = storedText(stored);
  const values = current && !listed.includes(current) ? [...listed, current] : listed;
  return [{ value: BROWSER_DEFAULT, label: 'Browser default' }, ...values.map((value) => ({ value, label: value }))];
};

export const GeneralSettings: React.FC = () => {
  // null until the read succeeds: saving before then would overwrite settings this form never showed.
  const [stored, setStored] = useState<GeneralPreferences | null>(null);
  // Only what the user changed; everything else is shown, and sent back, as stored.
  const [edits, setEdits] = useState<Partial<Record<Field, string>>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const read = async () => {
      try {
        const response = await apiClient.get('/settings');
        const settings = parsePreferences(response.data?.data);
        if (active) setStored(settings);
      } catch (error: any) {
        if (active) setLoadError(error.response?.data?.message || 'Failed to load settings');
      }
    };
    read();
    return () => {
      active = false;
    };
  }, []);

  const storedPage = storedText(stored?.defaultPage);
  const shown = {
    timezone: edits.timezone ?? storedText(stored?.timezone) ?? BROWSER_DEFAULT,
    dateFormat: edits.dateFormat ?? storedText(stored?.dateFormat) ?? BROWSER_DEFAULT,
    defaultPage: edits.defaultPage ?? (storedPage && DEFAULT_PAGES.includes(storedPage) ? storedPage : '/'),
  };
  const edit = (field: Field) => (value: string) => setEdits((current) => ({ ...current, [field]: value }));
  const disabled = stored === null || isLoading;

  const onSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (stored === null) return;
    setIsLoading(true);
    setErrorMessage(null);

    const body: GeneralPreferences = { language: 'en', defaultPage: '/', ...stored, ...edits };
    if (shown.timezone === BROWSER_DEFAULT) delete body.timezone;
    if (shown.dateFormat === BROWSER_DEFAULT) delete body.dateFormat;
    const { session } = usePreferencesStore.getState();

    try {
      const response = await apiClient.put('/settings', body);
      const saved = parsePreferences(response.data?.data);
      setStored(saved);
      setEdits({});
      usePreferencesStore.getState().save(saved, session);
      setSuccessMessage('Settings saved successfully');
      setTimeout(() => setSuccessMessage(null), 3000);
    } catch (error: any) {
      setErrorMessage(error.response?.data?.message || 'Failed to save settings');
      setTimeout(() => setErrorMessage(null), 3000);
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <SectionHeading className="mb-1">General Settings</SectionHeading>
        <p className="text-sm text-[var(--hh-text-muted)]">
          Customize your application preferences
        </p>
      </div>

      {successMessage && (
        <Banner tone="success" icon="check-circle" role="status">
          {successMessage}
        </Banner>
      )}

      {loadError && <Banner tone="danger" icon="warning-circle">{loadError}</Banner>}
      {errorMessage && <Banner tone="danger" icon="warning-circle">{errorMessage}</Banner>}

      <form onSubmit={onSubmit} className="max-w-2xl space-y-6">
        <div className="space-y-4">
          <Select
            id="language"
            size="sm"
            label="Language"
            value="en"
            onChange={() => undefined}
            options={languageOptions}
            disabled={disabled}
          />
          <Select
            id="timezone"
            size="sm"
            label="Timezone"
            value={shown.timezone}
            onChange={edit('timezone')}
            options={optionalOptions(timezones, stored?.timezone)}
            disabled={disabled}
          />
          <Select
            id="date-format"
            size="sm"
            label="Date Format"
            value={shown.dateFormat}
            onChange={edit('dateFormat')}
            options={optionalOptions(dateFormats, stored?.dateFormat)}
            disabled={disabled}
          />
          <Select
            id="default-page"
            size="sm"
            label="Default Page"
            value={shown.defaultPage}
            onChange={edit('defaultPage')}
            options={defaultPageOptions}
            disabled={disabled}
          />
        </div>

        <Button type="submit" disabled={disabled}>
          {isLoading ? 'Saving...' : 'Save Settings'}
        </Button>
      </form>
    </div>
  );
};
