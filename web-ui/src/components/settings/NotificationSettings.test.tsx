// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';

import { NotificationSettings } from './NotificationSettings';

describe('NotificationSettings', () => {
  it('says notifications are not available and offers nothing to set or save', () => {
    render(<NotificationSettings />);

    expect(screen.getByText('Notifications are not available yet')).toBeInTheDocument();
    for (const role of ['button', 'checkbox', 'combobox', 'textbox', 'switch', 'radio']) {
      expect({ role, controls: screen.queryAllByRole(role) }).toEqual({ role, controls: [] });
    }
  });
});
