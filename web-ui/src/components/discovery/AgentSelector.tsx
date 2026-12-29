// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import React, { useState, useEffect } from 'react';
import { apiClient } from '@/lib/api-client';
import { Badge, Banner, Button, FieldList, Select } from '@happy-technologies/design-system';
import { logClientError } from '@/utils/logger';

interface Agent {
  id: string;
  agent_id: string;
  hostname: string;
  reachable_networks: string[];
  provider_capabilities: string[];
  status: string;
  last_heartbeat_at: string;
}

interface AgentSelectorProps {
  method: 'agentless' | 'agent';
  provider: string;
  selectedAgentId?: string;
  onAgentChange: (agentId: string | undefined) => void;
  targetNetworks?: string[];
  error?: string;
}

/** What `POST /agents/find-best` takes: an IPv4 address, or an IPv4 CIDR range. */
const IPV4_TARGET = /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\/(3[0-2]|[12]?\d))?$/;

/** Why there is no recommendation: one of these shows whenever there is none. */
const REASONS = {
  noTargets: 'Enter a target to get a recommended agent.',
  notIpv4: 'A recommendation needs IPv4 addresses or CIDR ranges; hostnames are not looked up.',
  pending: 'Looking for a recommended agent…',
  refused:
    'No recommendation: private, reserved or blocked addresses, ranges over 4096 addresses, and CIDRs not starting at the network address are refused.',
  noneCovers: 'No active agent with a recent heartbeat covers all targets.',
  failed: 'The recommendation request failed.',
};

function reasonForFailure(err: unknown): string {
  const response = (err as { response?: { status?: number; data?: { error?: unknown } } } | undefined)?.response;
  if (response?.status === 400 && response.data?.error === 'Discovery target refused') return REASONS.refused;
  if (response?.status === 404) return REASONS.noneCovers;
  return REASONS.failed;
}

export const AgentSelector: React.FC<AgentSelectorProps> = ({
  method,
  provider,
  selectedAgentId,
  onAgentChange,
  targetNetworks = [],
  error,
}) => {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [answer, setAnswer] = useState<{ agentId?: string; reason?: string }>({});

  const targets = targetNetworks.map((target) => target.trim()).filter(Boolean);
  let localReason: string | undefined;
  if (targets.length === 0) localReason = REASONS.noTargets;
  else if (!targets.every((target) => IPV4_TARGET.test(target))) localReason = REASONS.notIpv4;
  // A string, so the request is sent once per change and not once per render.
  const request =
    method === 'agent' && !localReason ? JSON.stringify({ targetNetworks: targets, provider }) : undefined;

  useEffect(() => {
    if (method === 'agent') {
      fetchAgents();
    }
  }, [method, provider]);

  useEffect(() => {
    // An answer for other targets is dropped now, and one that arrives late is ignored.
    setAnswer({});
    if (!request) return;
    let current = true;
    apiClient
      .post<{ success: boolean; data: { agent_id?: string } }>('/agents/find-best', JSON.parse(request))
      .then((response) => {
        const agentId = response.data?.agent_id;
        if (current) setAnswer(agentId ? { agentId } : { reason: REASONS.failed });
      })
      .catch((err) => {
        logClientError('Error finding best agent:', err);
        if (current) setAnswer({ reason: reasonForFailure(err) });
      });
    return () => {
      current = false;
    };
  }, [request]);

  const fetchAgents = async () => {
    try {
      setLoading(true);
      const response = await apiClient.get<{ data?: Agent[] }>('/agents', {
        params: {
          status: 'active',
          provider,
        },
      });
      setAgents(response.data || []);
      setLoadFailed(false);
    } catch (err) {
      setLoadFailed(true);
      logClientError('Error fetching agents:', err);
    } finally {
      setLoaded(true);
      setLoading(false);
    }
  };

  if (method !== 'agent') {
    return null;
  }

  const activeAgents = agents.filter((a) => a.status === 'active');
  const recommendedAgent = localReason ? undefined : answer.agentId;
  const reason = localReason ?? answer.reason ?? REASONS.pending;

  const networkSummary = (agent: Agent) =>
    agent.reachable_networks.slice(0, 2).join(', ') +
    (agent.reachable_networks.length > 2 ? ` +${agent.reachable_networks.length - 2} more` : '');

  const selectedAgent = activeAgents.find((a) => a.agent_id === selectedAgentId);
  const listKnown = loaded && !loading && !loadFailed;

  const options = [
    { value: '', label: 'Choose an agent' },
    ...activeAgents.map((agent) => ({
      value: agent.agent_id,
      label: `${agent.hostname}${agent.agent_id === recommendedAgent ? ' (Best Match)' : ''} [${networkSummary(agent)}]`,
    })),
    // A stored agent the list does not hold still shows as the selection.
    ...(selectedAgentId && !selectedAgent
      ? [{ value: selectedAgentId, label: listKnown ? `${selectedAgentId} (not active)` : selectedAgentId }]
      : []),
  ];

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Select
          id="agent-selector"
          label="Discovery Agent"
          value={selectedAgentId || ''}
          onChange={(value) => {
            onAgentChange(value || undefined);
          }}
          options={options}
          disabled={loading}
          hint={loading ? 'Loading agents…' : undefined}
          error={error}
        />

        <Banner tone={recommendedAgent ? 'info' : 'neutral'} icon="sparkle" className="mt-2">
          {recommendedAgent ? (
            <>
              Recommended agent:{' '}
              <code className="hh-mono text-xs">
                {agents.find((a) => a.agent_id === recommendedAgent)?.hostname || recommendedAgent}
              </code>
            </>
          ) : (
            reason
          )}
        </Banner>

        {loadFailed && (
          <Banner tone="danger" icon="warning-circle" className="mt-2">
            Could not load agents for provider <strong>{provider}</strong>.{' '}
            <Button type="button" size="sm" variant="secondary" onClick={fetchAgents}>
              Try again
            </Button>
          </Banner>
        )}

        {listKnown && activeAgents.length === 0 && (
          <Banner tone="danger" icon="warning-circle" className="mt-2">
            No active agents found for provider <strong>{provider}</strong>.
            Please deploy and register an agent before using agent-based discovery.
          </Banner>
        )}

        {(selectedAgent || (selectedAgentId && (!loaded || loading))) && (
          <div className="mt-2 rounded-[var(--hh-radius-md)] bg-[var(--hh-bg-elevated)] p-3">
            <div className="mb-1 text-sm font-medium">Selected Agent Details:</div>
            {selectedAgent ? (
              <FieldList
                fields={[
                  ['Hostname', selectedAgent.hostname],
                  ['Networks', selectedAgent.reachable_networks.join(', ')],
                  [
                    'Capabilities',
                    <span key="caps" className="flex flex-wrap gap-1">
                      {selectedAgent.provider_capabilities.map((cap) => (
                        <Badge key={cap} variant="neutral">
                          {cap}
                        </Badge>
                      ))}
                    </span>,
                  ],
                ]}
              />
            ) : (
              <div className="text-sm text-[var(--hh-text-muted)]">Loading...</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
