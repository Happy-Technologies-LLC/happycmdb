// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import React, { useState } from 'react';
import { IconButton, PageHeader, TabPanel, Tabs } from '@happy-technologies/design-system';
import { PatternLibrary } from '@/components/ai/PatternLibrary';
import { DiscoverySessionsView } from '@/components/ai/DiscoverySessionsView';
import { CostAnalyticsDashboard } from '@/components/ai/CostAnalyticsDashboard';
import { PatternLearningOverview } from '@/components/ai/PatternLearningOverview';

type TabValue = 'overview' | 'patterns' | 'sessions' | 'analytics';

const TABS_ID = 'pattern-learning-tabs';
const TAB_OPTIONS: Array<{ value: TabValue; label: string }> = [
  { value: 'overview', label: 'Overview' },
  { value: 'patterns', label: 'Pattern Library' },
  { value: 'sessions', label: 'Discovery Sessions' },
  { value: 'analytics', label: 'Cost Analytics' },
];

const PatternLearning: React.FC = () => {
  const [tabValue, setTabValue] = useState<TabValue>('overview');

  // Only the selected tab mounts its view: each one loads its own data.
  const panel = (value: TabValue, view: React.ReactNode) => (
    <TabPanel tabsId={TABS_ID} value={value} selected={tabValue === value} className="space-y-6">
      {tabValue === value && view}
    </TabPanel>
  );

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="AI · Pattern Learning"
        title="AI Pattern Learning"
        lede="Patterns learned from AI discoveries. The shared pattern library is read-only."
        actions={<IconButton icon="question" variant="ghost" size="sm" aria-label="Help" />}
      />

      <Tabs
        id={TABS_ID}
        aria-label="Pattern learning sections"
        value={tabValue}
        onChange={setTabValue}
        options={TAB_OPTIONS}
      />

      {panel('overview', <PatternLearningOverview />)}
      {panel('patterns', <PatternLibrary />)}
      {panel('sessions', <DiscoverySessionsView />)}
      {panel('analytics', <CostAnalyticsDashboard />)}
    </div>
  );
};

export default PatternLearning;
