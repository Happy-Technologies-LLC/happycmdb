// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Connector egress (HAP-4190): the discovery egress rule, plus the internal addresses the server
 * operator listed in `CMDB_CONNECTOR_INTERNAL_ALLOWLIST`. The list comes from the process environment
 * only; nothing exports it, and a refusal reads the same whether an address is listed or not.
 */

import { BlockList, isIP } from 'net';

import { logger } from '../utils/logger';

import {
  DISCOVERY_TARGET_REFUSED, assertDiscoveryAddress, connectCheckedHost, resolveCheckedHost,
} from './discovery-egress';

/**
 * One list per family: Node's BlockList matches an IPv4-mapped IPv6 address against IPv4 rules, and an
 * IPv4 address against a wide IPv6 rule, so no address is ever decided by the other family's rules.
 */
type FamilyLists = Record<4 | 6, BlockList>;
const emptyLists = (): FamilyLists => ({ 4: new BlockList(), 6: new BlockList() });

/** The only space an operator can open; loopback, link-local, mapped and reserved addresses are outside it. */
const internal = emptyLists();
internal[4].addSubnet('10.0.0.0', 8, 'ipv4');
internal[4].addSubnet('172.16.0.0', 12, 'ipv4');
internal[4].addSubnet('192.168.0.0', 16, 'ipv4');
internal[4].addSubnet('100.64.0.0', 10, 'ipv4');
internal[6].addSubnet('fc00::', 7, 'ipv6');

/** Cloud metadata and credential endpoints, refused even when listed. */
const metadata = emptyLists();
for (const address of ['168.63.129.16', '100.100.100.200']) {
  metadata[4].addAddress(address, 'ipv4');
}
for (const address of ['fd00:ec2::254', 'fd00:ec2::23', 'fd20:ce::254', 'fd00:c1::a9fe:a9fe', 'fd00:42::42']) {
  metadata[6].addAddress(address, 'ipv6');
}

/** Comma-separated addresses and CIDRs. Any item that does not parse empties the whole list. */
function parseAllowlist(value: string): FamilyLists {
  const lists = emptyLists();
  for (const item of value.split(',')) {
    const entry = item.trim();
    if (entry === '') {
      continue;
    }
    const [address = '', prefix, extra] = entry.split('/');
    const family = isIP(address) as 0 | 4 | 6;
    const bits = family === 4 ? 32 : 128;
    if (family === 0 || address.includes('%') || extra !== undefined ||
      (prefix !== undefined && !(/^(0|[1-9]\d{0,2})$/.test(prefix) && Number(prefix) <= bits))) {
      logger.error('CMDB_CONNECTOR_INTERNAL_ALLOWLIST is malformed; no internal address is allowed to connectors');
      return emptyLists();
    }
    lists[family].addSubnet(address, prefix === undefined ? bits : Number(prefix), family === 4 ? 'ipv4' : 'ipv6');
  }
  return lists;
}

/** Parsed once per value of the variable, so a malformed one is logged once and not on every connect. */
let parsed: { value: string; lists: FamilyLists } | undefined;

function allowlist(): FamilyLists {
  const value = process.env['CMDB_CONNECTOR_INTERNAL_ALLOWLIST'] ?? '';
  if (parsed?.value !== value) {
    parsed = { value, lists: parseAllowlist(value) };
  }
  return parsed.lists;
}

/** A listed internal address, or whatever discovery egress allows. A zone id is never allowed. */
function assertConnectorAddress(address: string): void {
  if (address.includes('%')) {
    throw new Error(DISCOVERY_TARGET_REFUSED);
  }
  const family = isIP(address) as 0 | 4 | 6;
  if (family !== 0) {
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (internal[family].check(address, type) && !metadata[family].check(address, type) &&
      allowlist()[family].check(address, type)) {
      return;
    }
  }
  assertDiscoveryAddress(address);
}

/** `resolveDiscoveryHost`, also accepting listed internal addresses. Every DNS answer must pass. */
export async function resolveConnectorHost(host: string): Promise<string> {
  return resolveCheckedHost(host, assertConnectorAddress);
}

/** `connectDiscoveryHost`, also accepting listed internal addresses. */
export async function connectConnectorHost(host: string, pinned: string): Promise<string> {
  return connectCheckedHost(host, pinned, assertConnectorAddress);
}
