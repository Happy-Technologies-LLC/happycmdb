// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Discovery settings component
 * Cloud provider credentials and discovery configuration
 */

import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Banner, Button, Disclosure, Icon, Input, Label, SectionHeading } from '@happy-technologies/design-system';
import { apiClient } from '../../services/api';
import { SecretInput, SecretTextarea } from '@/components/ui/secret-input';

interface ProviderCredentials {
  aws?: {
    accessKeyId: string;
    secretAccessKey: string;
    region: string;
  };
  azure?: {
    subscriptionId: string;
    tenantId: string;
    clientId: string;
    clientSecret: string;
  };
  gcp?: {
    projectId: string;
    credentials: string;
  };
  ssh?: {
    privateKey: string;
    username: string;
  };
}

interface ConnectionStatus {
  provider: string;
  status: 'idle' | 'success' | 'error';
  message?: string;
}

type ProviderKey = keyof ProviderCredentials;

/** What the server holds for one provider: the non-secret values, and only whether a secret is stored. */
interface StoredProvider {
  config: Record<string, unknown>;
  hasCredentials: boolean;
}

/**
 * `text` fields are plain DS inputs. `secret` and `secret-text` fields stay on the HAP-1213 secret inputs, whose value
 * never reaches a DOM attribute or text node (the DS ships no secret field). The AWS access key id is stored encrypted
 * by the server like the secret key, so it is a secret field; `type="text"` keeps it unmasked as before.
 */
type ProviderField =
  | { key: string; id: string; label: string; kind: 'text'; placeholder?: string }
  | { key: string; id: string; label: string; kind: 'secret'; masked: boolean }
  | { key: string; id: string; label: string; kind: 'secret-text' };

const PROVIDERS: Array<{ key: ProviderKey; title: string; fields: ProviderField[] }> = [
  {
    key: 'aws',
    title: 'AWS',
    fields: [
      { key: 'accessKeyId', id: 'aws-access-key', label: 'Access Key ID', kind: 'secret', masked: false },
      { key: 'secretAccessKey', id: 'aws-secret-key', label: 'Secret Access Key', kind: 'secret', masked: true },
      { key: 'region', id: 'aws-region', label: 'Region', kind: 'text', placeholder: 'us-east-1' },
    ],
  },
  {
    key: 'azure',
    title: 'Azure',
    fields: [
      { key: 'subscriptionId', id: 'azure-subscription', label: 'Subscription ID', kind: 'text' },
      { key: 'tenantId', id: 'azure-tenant', label: 'Tenant ID', kind: 'text' },
      { key: 'clientId', id: 'azure-client', label: 'Client ID', kind: 'text' },
      { key: 'clientSecret', id: 'azure-secret', label: 'Client Secret', kind: 'secret', masked: true },
    ],
  },
  {
    key: 'gcp',
    title: 'Google Cloud Platform',
    fields: [
      { key: 'projectId', id: 'gcp-project', label: 'Project ID', kind: 'text' },
      { key: 'credentials', id: 'gcp-credentials', label: 'Service Account Credentials (JSON)', kind: 'secret-text' },
    ],
  },
  {
    key: 'ssh',
    title: 'SSH',
    fields: [
      { key: 'username', id: 'ssh-username', label: 'Username', kind: 'text' },
      { key: 'privateKey', id: 'ssh-private-key', label: 'Private Key', kind: 'secret-text' },
    ],
  },
];

export const DiscoverySettings: React.FC = () => {
  const [credentials, setCredentials] = useState<ProviderCredentials>({});
  const [connectionStatus, setConnectionStatus] = useState<Record<string, ConnectionStatus>>({});
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({});
  // A provider is editable only once its read succeeded: saving before then would overwrite values never shown.
  const [stored, setStored] = useState<Partial<Record<ProviderKey, StoredProvider>>>({});
  const [loadErrors, setLoadErrors] = useState<Partial<Record<ProviderKey, string>>>({});

  useEffect(() => {
    let active = true;
    const read = async (provider: ProviderKey) => {
      try {
        const response = await apiClient.get(`/settings/discovery/${provider}`);
        const { config, has_credentials: hasCredentials } = response.data.data;
        if (active) setStored((prev) => ({ ...prev, [provider]: { config, hasCredentials } }));
      } catch (error: any) {
        const message = error.response?.data?.message || 'Failed to load saved settings';
        if (active) setLoadErrors((prev) => ({ ...prev, [provider]: message }));
      }
    };
    for (const { key } of PROVIDERS) read(key);
    return () => {
      active = false;
    };
  }, []);

  const handleCredentialChange = (provider: string, field: string, value: string) => {
    setCredentials((prev) => ({
      ...prev,
      [provider]: {
        ...prev[provider as keyof ProviderCredentials],
        [field]: value,
      },
    }));
  };

  const saveCredentials = async (provider: ProviderKey, fields: ProviderField[]) => {
    // Only what was typed: the server keeps every stored value that is not sent.
    const typed: Record<string, string> = credentials[provider] ?? {};
    try {
      await apiClient.put(`/settings/discovery/${provider}`, { credentials: typed });
      if (fields.some((field) => field.kind !== 'text' && typed[field.key])) {
        setStored((prev) => ({ ...prev, [provider]: { ...prev[provider]!, hasCredentials: true } }));
      }

      setConnectionStatus((prev) => ({
        ...prev,
        [provider]: {
          provider,
          status: 'success',
          message: 'Credentials saved successfully',
        },
      }));
    } catch (error: any) {
      setConnectionStatus((prev) => ({
        ...prev,
        [provider]: {
          provider,
          status: 'error',
          message: error.response?.data?.message || 'Failed to save credentials',
        },
      }));
    }
  };

  const renderStatus = (provider: string) => {
    const status = connectionStatus[provider];
    if (!status) return null;

    if (status.status === 'success') {
      return <Icon name="check-circle" size={20} className="text-[var(--hh-success-text)]" />;
    }

    if (status.status === 'error') {
      return <Icon name="x-circle" size={20} className="text-[var(--hh-error-text)]" />;
    }

    return null;
  };

  const toggleSection = (provider: string, open: boolean) => {
    setOpenSections((prev) => ({ ...prev, [provider]: open }));
  };

  const renderField = (provider: ProviderKey, field: ProviderField) => {
    const typed = (credentials[provider] as Record<string, string> | undefined)?.[field.key];
    const disabled = !stored[provider];
    const onChange = (e: { target: { value: string } }) =>
      handleCredentialChange(provider, field.key, e.target.value);

    if (field.kind === 'text') {
      const saved = stored[provider]?.config[field.key];
      return (
        <Input
          key={field.id}
          id={field.id}
          size="sm"
          label={field.label}
          value={typed ?? (typeof saved === 'string' ? saved : '')}
          placeholder={field.placeholder}
          disabled={disabled}
          onChange={onChange}
        />
      );
    }
    return (
      <div key={field.id} className="flex flex-col gap-2">
        <Label htmlFor={field.id}>{field.label}</Label>
        {field.kind === 'secret' ? (
          <SecretInput
            id={field.id}
            type={field.masked ? 'password' : 'text'}
            autoComplete={field.masked ? undefined : 'off'}
            value={typed || ''}
            disabled={disabled}
            onChange={onChange}
          />
        ) : (
          <SecretTextarea id={field.id} rows={4} value={typed || ''} disabled={disabled} onChange={onChange} />
        )}
      </div>
    );
  };

  return (
    <div className="space-y-6">
      <div>
        <SectionHeading className="mb-1">Discovery Settings</SectionHeading>
        <p className="text-sm text-[var(--hh-text-muted)]">
          Discovery does not use these settings yet. Keep the secrets discovery uses in{' '}
          <Link to="/credentials" className="text-[var(--hh-accent-text)] underline">Credentials</Link>.
        </p>
      </div>

      <div className="space-y-2">
        {PROVIDERS.map(({ key, title, fields }) => (
          <div key={key} className="rounded-[var(--hh-radius-lg)] border border-[var(--hh-hairline)] px-4">
            <Disclosure
              open={Boolean(openSections[key])}
              onOpenChange={(open) => toggleSection(key, open)}
              title={
                <span className="flex items-center gap-3">
                  <span>{title}</span>
                  {renderStatus(key)}
                </span>
              }
            >
              <div className="space-y-4 pt-1 pr-1">
                {connectionStatus[key]?.message &&
                  (connectionStatus[key].status === 'success' ? (
                    <Banner tone="success" role="status">
                      {connectionStatus[key].message}
                    </Banner>
                  ) : (
                    <Banner tone="danger">{connectionStatus[key].message}</Banner>
                  ))}
                {loadErrors[key] && <Banner tone="danger">{loadErrors[key]}</Banner>}
                {stored[key]?.hasCredentials && (
                  <p className="text-sm text-[var(--hh-text-muted)]">secret stored</p>
                )}
                {fields.map((field) => renderField(key, field))}
                <div className="flex gap-2">
                  <Button onClick={() => saveCredentials(key, fields)} disabled={!stored[key]}>Save</Button>
                </div>
              </div>
            </Disclosure>
          </div>
        ))}
      </div>
    </div>
  );
};
