// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Save-time target check for connector configurations (HAP-4189). Same policy as discovery egress:
 * no private, loopback, link-local, metadata or platform target. The connect-time check in
 * integration-framework `guarded-http` is the enforcement point; this one refuses a bad target early.
 */

import { isIP } from 'net';

import { resolveDiscoveryHost } from './discovery-egress';

export const CONNECTOR_TARGET_REFUSED = 'Connector target refused';

export class ConnectorTargetError extends Error {
  constructor() {
    super(CONNECTOR_TARGET_REFUSED);
    this.name = 'ConnectorTargetError';
  }
}

/** A request cannot fan out more DNS lookups than this. */
const MAX_CONNECTOR_TARGET_HOSTS = 32;

/** All lookups of one request share this; a name that has not resolved by then is refused. */
const TARGET_CHECK_DEADLINE_MS = 5000;

/** Half of libuv's default thread pool, where lookups run: hung ones cannot fill it. */
const TARGET_CHECK_CONCURRENCY = 2;

/** `connection` fields that name a target, bare or as a URL, in the connector manifests. */
const ADDRESS_FIELDS: ReadonlySet<string> = new Set([
  'controller_url', 'tenant_url', 'server_url', 'base_url', 'site', 'management_url', 'host',
  'environment_url', 'domain', 'grid_master_url', 'jamf_url', 'instance_url', 'server', 'api_url',
  'cluster_url', 'prism_url', 'okta_domain', 'prometheus_url', 'rancher_url', 'vcenter_host', 'auth_url',
  'enterprise_manager_url', 'subdomain',
]);

/** Host of a URL without IPv6 brackets; '' for a URL with no host; undefined when it is not a URL. */
function urlHost(value: string): string | undefined {
  let hostname: string;
  try {
    ({ hostname } = new URL(value));
  } catch {
    return undefined;
  }
  return hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
}

/** The host an address field makes a connector contact. */
function addressFieldHost(field: string, value: unknown): string {
  if (typeof value !== 'string') {
    throw new ConnectorTargetError();
  }
  if (field === 'site') {
    return `api.${value}`;
  }
  if (field === 'subdomain') {
    return `${value}.zendesk.com`;
  }
  if (isIP(value) !== 0) {
    return value;
  }
  const hasScheme = value.includes('://');
  // A URL parser reads `host\instance` as `host/instance` and would check only part of the value.
  if (!hasScheme && value.includes('\\')) {
    throw new ConnectorTargetError();
  }
  const host = urlHost(hasScheme ? value : `http://${value}`);
  if (host === undefined || host === '') {
    throw new ConnectorTargetError();
  }
  return host;
}

/**
 * Refuse a configuration naming an internal target: every address field of `connection`, and every
 * other string at any depth that is itself a URL with a host. Text that merely contains a URL (a key
 * file, a kubeconfig) and a bare address outside an address field are not targets.
 *
 * @throws ConnectorTargetError
 */
export async function assertConnectorTargets(
  connection: unknown,
  options: unknown,
  resourceConfigs: unknown
): Promise<void> {
  const hosts = new Set<string>();
  const values: unknown[] = [options, resourceConfigs];

  if (connection !== null && typeof connection === 'object' && !Array.isArray(connection)) {
    for (const [field, value] of Object.entries(connection)) {
      if (!ADDRESS_FIELDS.has(field)) {
        values.push(value);
      } else if (value !== undefined && value !== null && value !== '') {
        hosts.add(addressFieldHost(field, value).toLowerCase());
      }
    }
  } else {
    values.push(connection);
  }

  // An explicit stack: a deeply nested document must not overflow the call stack.
  while (values.length > 0) {
    const value = values.pop();
    if (typeof value === 'string') {
      const host = urlHost(value);
      if (host !== undefined && host !== '') {
        hosts.add(host.toLowerCase());
      }
    } else if (value !== null && typeof value === 'object') {
      for (const item of Object.values(value)) {
        values.push(item);
      }
    }
  }

  if (hosts.size > MAX_CONNECTOR_TARGET_HOSTS) {
    throw new ConnectorTargetError();
  }
  let timer: NodeJS.Timeout | undefined;
  let settled = false;
  const pending = hosts.values();
  // Each worker takes the next host; none starts once the request has its answer.
  const worker = async (): Promise<void> => {
    for (const host of pending) {
      if (settled) {
        return;
      }
      await resolveDiscoveryHost(host);
    }
  };
  try {
    await Promise.race([
      Promise.all(Array.from({ length: TARGET_CHECK_CONCURRENCY }, worker)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(reject, TARGET_CHECK_DEADLINE_MS);
      }),
    ]);
  } catch {
    throw new ConnectorTargetError();
  } finally {
    settled = true;
    clearTimeout(timer);
  }
}
