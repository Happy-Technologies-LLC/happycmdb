// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Notification settings component
 * Nothing sends notifications yet, so there is nothing to configure or save (HAP-4196).
 */

import React from 'react';
import { SectionHeading } from '@happy-technologies/design-system';

export const NotificationSettings: React.FC = () => (
  <div className="space-y-2">
    <SectionHeading className="mb-1">Notification Settings</SectionHeading>
    <p className="text-sm text-[var(--hh-text-muted)]">Notifications are not available yet</p>
  </div>
);
