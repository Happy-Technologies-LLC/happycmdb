// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * The connector write actions (deploy, run, delete) shared by the Definitions tab and the Connector Catalog.
 * The server routes behind all three require `write`: callers put their controls under
 * `<RequirePermission permission="write">`.
 */

import { useMemo } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ConfirmDialog } from '@happy-technologies/design-system';
import { toast } from 'sonner';
import { connectorRunErrorMessage, connectorsApi } from '../../api/connectors';
import { ConnectorConfigModal } from './ConnectorConfigModal';

export interface ConnectorTemplate {
  type: string;
  name: string;
  description: string;
  icon: string;
  category: 'itsm' | 'cloud' | 'monitoring' | 'custom';
  config_schema: Record<string, any>;
}

// Icon mapping for connector types
const CONNECTOR_ICONS: Record<string, string> = {
  servicenow: '🔷',
  jira: '📘',
  sccm: '🪟',
  intune: '📱',
  jamf: '🍎',
  crowdstrike: '🦅',
  defender: '🛡️',
  datadog: '🐕',
  dynatrace: '📊',
  appdynamics: '📈',
  tenable: '🔒',
  infoblox: '🌐',
  cisco_meraki: '📡',
  wiz: '☁️',
  veeam: '💾',
  rubrik: '📦',
  prometheus: '🔥',
  bmc_remedy: '🔶',
  splunk: '🔍',
  custom: '⚙️',
};

// Category mapping based on connector metadata
const getCategoryFromTags = (tags: string[] = []): 'itsm' | 'cloud' | 'monitoring' | 'custom' => {
  if (tags.some(t => ['itsm', 'ticketing', 'cmdb'].includes(t.toLowerCase()))) return 'itsm';
  if (tags.some(t => ['monitoring', 'apm', 'observability'].includes(t.toLowerCase()))) return 'monitoring';
  if (tags.some(t => ['cloud', 'infrastructure'].includes(t.toLowerCase()))) return 'cloud';
  return 'custom';
};

// Transform API connector to UI template format
const transformConnectorToTemplate = (connector: any): ConnectorTemplate => {
  const connectionSchema = connector.configuration_schema?.properties || connector.connection_schema?.properties || {};

  // Transform schema to config_schema format expected by modal
  const config_schema: Record<string, any> = {};
  Object.entries(connectionSchema).forEach(([key, schema]: [string, any]) => {
    config_schema[key] = {
      type: schema.type === 'boolean' ? 'checkbox' : schema.type === 'integer' ? 'number' : schema.format === 'password' ? 'password' : 'string',
      required: schema.required || false,
      label: schema.title || key.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase()),
      description: schema.description,
      default: schema.default,
      options: schema.enum,
      // HAP-1895: the modal picks SecretInput/SecretTextarea from these, not from `type`.
      format: schema.format,
      sensitive: schema.sensitive === true,
    };
  });

  return {
    type: connector.connector_type,
    name: connector.name,
    description: connector.description || '',
    icon: CONNECTOR_ICONS[connector.connector_type] || '🔌',
    category: connector.category?.toLowerCase() === 'connector' ? getCategoryFromTags(connector.tags) : 'custom',
    config_schema,
  };
};

/** The installed connectors (GET /connectors/installed), each as the template the configuration wizard takes. */
export function useInstalledTemplates() {
  const query = useQuery({
    queryKey: ['connectors', 'installed'],
    queryFn: connectorsApi.listInstalled,
  });
  const templates = useMemo(() => (query.data ?? []).map(transformConnectorToTemplate), [query.data]);
  return { query, templates };
}

/** The configuration wizard for `template`; finishing it creates the connector configuration. */
export function ConnectorDeployModal({ template, onClose }: { template: ConnectorTemplate; onClose: () => void }) {
  const queryClient = useQueryClient();
  return (
    <ConnectorConfigModal
      template={template}
      onClose={onClose}
      onDeploy={async (config) => {
        try {
          await connectorsApi.create({
            name: config.name,
            connector_type: config.type,
            enabled: config.enabled,
            schedule: config.schedule.cron_expression,
            schedule_enabled: config.schedule.enabled,
            connection: config.connection,
            enabled_resources: config.enabled_resources,
            resource_configs: config.field_mappings,
          });
          toast.success(`${template.name} connector deployed!`);
          onClose();
          queryClient.invalidateQueries({ queryKey: ['connectors'] });
        } catch {
          toast.error('Failed to deploy connector');
        }
      }}
    />
  );
}

/** Starts a run of one deployed connector configuration. */
export function useRunConnector() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (configId: string) => connectorsApi.run(configId),
    onSuccess: () => {
      toast.success('Connector started successfully');
      queryClient.invalidateQueries({ queryKey: ['connectors'] });
    },
    onError: (error) => toast.error(connectorRunErrorMessage(error)),
  });
}

/** Asks before deleting `connector`; open while it is set. */
export function ConnectorDeleteDialog({
  connector,
  onClose,
}: {
  connector: { id: string; name: string } | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const deleteMutation = useMutation({
    mutationFn: (id: string) => connectorsApi.delete(id),
    onSuccess: () => {
      toast.success('Connector deleted');
      queryClient.invalidateQueries({ queryKey: ['connectors'] });
      onClose();
    },
    onError: () => toast.error('Failed to delete connector'),
  });
  return (
    <ConfirmDialog
      open={!!connector}
      tone="danger"
      title="Delete Connector"
      body={`Are you sure you want to delete "${connector?.name}"? This action cannot be undone.`}
      confirmLabel="Delete"
      onConfirm={() => deleteMutation.mutate(connector!.id)}
      onCancel={onClose}
    />
  );
}
