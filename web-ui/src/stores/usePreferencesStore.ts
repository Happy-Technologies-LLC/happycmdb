// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * The signed-in user's general settings, in memory only (HAP-4196). AuthContext reads them on sign-in and session
 * restore and clears them on sign-out; the General settings form updates them on save.
 */

import { create } from 'zustand';

/** `GET /settings` data: what this user saved, possibly nothing. Values are as stored, so not trusted to be valid. */
export interface GeneralPreferences {
  language?: unknown;
  timezone?: unknown;
  dateFormat?: unknown;
  defaultPage?: unknown;
  [key: string]: unknown;
}

/** The only stored default pages sign-in navigates to; any other stored string opens `/`. */
export const DEFAULT_PAGES = ['/', '/cis', '/?view=graph', '/discovery', '/jobs'];

export function parsePreferences(data: unknown): GeneralPreferences {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new Error('The settings response holds no settings object');
  }
  return data as GeneralPreferences;
}

interface PreferencesState {
  settings: GeneralPreferences | null;
  /** Advances whenever the settings are dropped: a save answered for an earlier user is ignored. */
  session: number;
  /** The result of a read. A save that landed while it was in flight is newer and wins. */
  load: (settings: GeneralPreferences) => void;
  save: (settings: GeneralPreferences, session: number) => void;
  clear: () => void;
}

export const usePreferencesStore = create<PreferencesState>((set) => ({
  settings: null,
  session: 0,
  load: (settings) => set((state) => (state.settings === null ? { settings } : state)),
  save: (settings, session) => set((state) => (state.session === session ? { settings } : state)),
  clear: () => set((state) => ({ settings: null, session: state.session + 1 })),
}));
