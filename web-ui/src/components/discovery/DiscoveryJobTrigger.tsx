// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import React from 'react';
import { Card, SectionHeading } from '@happy-technologies/design-system';
import { useNavigate } from 'react-router-dom';
import { DiscoveryDefinitionInput } from '../../services/discovery.service';
import DiscoveryDefinitionForm from './DiscoveryDefinitionForm';
import { logClientError } from '../../utils/logger';

interface DiscoveryJobTriggerProps {
  /** The page's own create, so its Definitions tab already lists what was saved here. */
  onCreateDefinition: (data: DiscoveryDefinitionInput) => Promise<void>;
}

export const DiscoveryJobTrigger: React.FC<DiscoveryJobTriggerProps> = ({ onCreateDefinition }) => {
  const navigate = useNavigate();

  const handleSave = async (data: DiscoveryDefinitionInput) => {
    try {
      await onCreateDefinition(data);
      navigate('/discovery?tab=definitions');
    } catch (error) {
      logClientError('Failed to save definition:', error);
    }
  };

  return (
    <Card>
      <div className="mb-6">
        <SectionHeading className="mb-1">Ad Hoc Discovery</SectionHeading>
        <p className="text-sm text-[var(--hh-text-muted)]">Save a configuration as a reusable definition.</p>
      </div>

      <DiscoveryDefinitionForm onSubmit={handleSave} onCancel={() => navigate('/discovery?tab=dashboard')} />
    </Card>
  );
};

export default DiscoveryJobTrigger;
