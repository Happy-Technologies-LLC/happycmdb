// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { lookup } from 'dns/promises';
import { BlockList, isIP } from 'net';

export const DISCOVERY_TARGET_REFUSED = 'Discovery target refused';

// Refuse reserved/non-global space as well as the explicitly prohibited private,
// metadata and platform ranges. Never pass an unparsed target to a network client.
const V4: Array<[string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
  ['168.63.129.16', 32], ['100.100.100.200', 32],
];
const blocked = new BlockList();
for (const [address, prefix] of V4) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7],
  ['fe80::', 10], ['ff00::', 8], ['2001::', 32],
  ['2001:db8::', 32], ['2002::', 16],
] as Array<[string, number]>) blocked.addSubnet(address, prefix, 'ipv6');

const platformNames: Record<string, true> = {
  postgres: true, postgresql: true, redis: true, neo4j: true, 'api-server': true,
  database: true, db: true, mysql: true, mongodb: true, elasticsearch: true,
  kafka: true, rabbitmq: true, localhost: true, metadata: true,
};

function ipv4Number(value: string): number {
  const parts = value.split('.');
  if (parts.length !== 4 || parts.some(part => !/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255)) {
    throw new Error(DISCOVERY_TARGET_REFUSED);
  }
  return parts.reduce((number, part) => (number * 256 + Number(part)) >>> 0, 0);
}

export function assertDiscoveryAddress(address: string): void {
  const family = isIP(address);
  if (!family || blocked.check(address, family === 4 ? 'ipv4' : 'ipv6') ||
    (family === 6 && !['2', '3'].includes(address[0]!.toLowerCase()))) {
    throw new Error(DISCOVERY_TARGET_REFUSED);
  }
  if (family === 4) ipv4Number(address); // Reject alternative numeric representations.
}

export function assertDiscoveryHostname(host: string): void {
  assertCheckedHostname(host, assertDiscoveryAddress);
}

/**
 * The hostname rules, with the address rule for a literal supplied by the caller. This and the two
 * other `*Checked*` helpers are for `connector-egress`; the package index does not export them.
 */
export function assertCheckedHostname(host: string, assertAddress: (address: string) => void): void {
  const name = typeof host === 'string' ? host.toLowerCase().replace(/\.$/, '') : '';
  if (typeof host !== 'string' || host.length > 253 || !host ||
    /[^a-zA-Z0-9.\-:]/.test(host) || host.startsWith('-') ||
    name.split('.').some(label => platformNames[label] === true) ||
    name.endsWith('.internal') || name.endsWith('.localhost') ||
    name.endsWith('.local') || name.endsWith('.svc')) {
    throw new Error(DISCOVERY_TARGET_REFUSED);
  }
  if (isIP(host)) assertAddress(host);
  else if (!/^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*\.?$/.test(host)) {
    throw new Error(DISCOVERY_TARGET_REFUSED);
  }
}

/**
 * DNS is checked twice; callers must connect to the returned *numeric* IP, never the hostname.
 * A refusal because the lookup itself failed carries the lookup error as `cause`; a policy refusal has none.
 */
export async function resolveDiscoveryHost(host: string): Promise<string> {
  return resolveCheckedHost(host, assertDiscoveryAddress);
}

/** Recheck DNS immediately at the socket boundary, then pin the original IP. */
export async function connectDiscoveryHost(host: string, pinned: string): Promise<string> {
  return connectCheckedHost(host, pinned, assertDiscoveryAddress);
}

/** `resolveDiscoveryHost` with the address rule supplied by the caller; every DNS answer must pass it. */
export async function resolveCheckedHost(host: string, assertAddress: (address: string) => void): Promise<string> {
  assertCheckedHostname(host, assertAddress);
  if (isIP(host)) return host;
  let results;
  try {
    results = await lookup(host, { all: true, verbatim: true });
  } catch (error) {
    throw new Error(DISCOVERY_TARGET_REFUSED, { cause: error });
  }
  if (!results.length) throw new Error(DISCOVERY_TARGET_REFUSED);
  for (const result of results) assertAddress(result.address);
  return results[0]!.address;
}

/** `connectDiscoveryHost` with the address rule supplied by the caller. */
export async function connectCheckedHost(
  host: string,
  pinned: string,
  assertAddress: (address: string) => void
): Promise<string> {
  assertAddress(pinned);
  if (!isIP(host)) {
    const current = await resolveCheckedHost(host, assertAddress);
    if (current !== pinned) throw new Error(DISCOVERY_TARGET_REFUSED);
  }
  return pinned;
}

// HAP-1079: code constants, never configuration; raising them is a reviewed change.
export const MAX_DISCOVERY_RANGE_ADDRESSES = 4096; // IPv4 /20, IPv6 /116
export const MAX_DISCOVERY_SCAN_ADDRESSES = 65536; // per definition and per nmap batch
// HAP-4349: what a definition may be saved, run or enabled with, per range and in total. The two caps above stay for
// stored rows, agent networks and the worker.
export const MAX_DISCOVERY_DEFINITION_ADDRESSES = 1024;

/** A hostname or IP literal is one pinned address; a CIDR is 2^(bits - prefix), NaN for a prefix that is no number. */
function addressCount(target: string): number {
  const [address = '', prefix] = target.split('/');
  return prefix === undefined ? 1 : 2 ** ((isIP(address) === 6 ? 128 : 32) - Number(prefix));
}

/** Refuse any target above the per-range cap or a batch above the total cap; NaN fails closed. */
export function assertDiscoveryScanVolume(targets: readonly string[]): void {
  let total = 0;
  for (const target of targets) {
    const count = addressCount(target);
    if (!(count <= MAX_DISCOVERY_RANGE_ADDRESSES)) throw new Error(DISCOVERY_TARGET_REFUSED);
    total += count;
  }
  if (!(total <= MAX_DISCOVERY_SCAN_ADDRESSES)) throw new Error(DISCOVERY_TARGET_REFUSED);
}

/** Refuse ranges touching any blocked address; no nmap range or option syntax. */
export function assertDiscoveryRange(range: string): string {
  if (typeof range !== 'string') throw new Error(DISCOVERY_TARGET_REFUSED);
  const [address, prefixText, extra] = range.split('/');
  if (extra !== undefined || !address || (prefixText !== undefined && !/^(0|[1-9]\d?)$/.test(prefixText))) {
    throw new Error(DISCOVERY_TARGET_REFUSED);
  }
  assertDiscoveryAddress(address);
  const family = isIP(address);
  if (prefixText === undefined) return address;
  const prefix = Number(prefixText);
  if (family === 6) {
    if (prefix !== 128) throw new Error(DISCOVERY_TARGET_REFUSED);
    return address;
  }
  if (prefix < 1 || prefix > 32 || 2 ** (32 - prefix) > MAX_DISCOVERY_RANGE_ADDRESSES) throw new Error(DISCOVERY_TARGET_REFUSED);
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  const network = (ipv4Number(address) & mask) >>> 0;
  if (network !== ipv4Number(address)) throw new Error(DISCOVERY_TARGET_REFUSED);
  for (const [blockedIp, blockedPrefix] of V4) {
    const overlapMask = (0xffffffff << (32 - Math.min(prefix, blockedPrefix))) >>> 0;
    if (((network & overlapMask) >>> 0) === ((ipv4Number(blockedIp) & overlapMask) >>> 0)) {
      throw new Error(DISCOVERY_TARGET_REFUSED);
    }
  }
  return range;
}

/**
 * Refuse definition targets that together exceed the definition cap. An entry that cannot be counted (a malformed
 * stored row) adds nothing: the configuration check refuses that row.
 */
export function assertDiscoveryDefinitionVolume(targets: readonly string[]): void {
  let total = 0;
  for (const target of targets) {
    const count = addressCount(target);
    if (count > 0) {
      total += count;
    }
  }
  if (total > MAX_DISCOVERY_DEFINITION_ADDRESSES) {
    throw new Error(DISCOVERY_TARGET_REFUSED);
  }
}

/** The operator's excluded addresses (`DISCOVERY_EXCLUDED_CIDRS`). */
export interface DiscoveryExclusions {
  /** Whether the literal `address`, or the CIDR `address/prefix`, shares any address with the list. */
  overlaps(address: string, prefix?: number): boolean;
}

/** Comma-separated IP literals or CIDRs. Unset, empty or any bad entry: null, the whole list is invalid. */
export function parseDiscoveryExclusions(value: string | undefined): DiscoveryExclusions | null {
  if (value === undefined || value.trim() === '') {
    return null;
  }
  const list = new BlockList();
  const entries: Array<[string, 'ipv4' | 'ipv6']> = [];
  for (const entry of value.split(',')) {
    const [address = '', prefix, extra] = entry.trim().split('/');
    const family = /^[0-9a-fA-F.:]+$/.test(address) ? isIP(address) : 0;
    if (family === 0 || extra !== undefined ||
      (prefix !== undefined && !(/^(0|[1-9]\d{0,2})$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128)))) {
      return null;
    }
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (prefix === undefined) {
      list.addAddress(address, type);
    } else {
      list.addSubnet(address, Number(prefix), type);
    }
    entries.push([address, type]);
  }
  return {
    overlaps(address, prefix) {
      const type = isIP(address) === 6 ? 'ipv6' : 'ipv4';
      if (list.check(address, type)) {
        return true;
      }
      if (prefix === undefined) {
        return false;
      }
      // The other direction: an entry that lies inside the asked range.
      const range = new BlockList();
      range.addSubnet(address, prefix, type);
      return entries.some(([listed, listedType]) => range.check(listed, listedType));
    },
  };
}

/** One definition target, without DNS: refuse platform names, blocked literals and CIDRs, and listed exclusions. */
export function assertDiscoveryTarget(target: string, exclusions: DiscoveryExclusions | null): void {
  if (!target.includes('/') && isIP(target) === 0) {
    assertDiscoveryHostname(target);
    return;
  }
  assertDiscoveryRange(target);
  const [address = '', prefix] = target.split('/');
  if (exclusions?.overlaps(address, prefix === undefined ? undefined : Number(prefix)) === true) {
    throw new Error(DISCOVERY_TARGET_REFUSED);
  }
}

/** `assertDiscoveryTarget`, then every DNS answer of a hostname must be public and outside the exclusion list. */
export async function assertResolvedDiscoveryTarget(target: string, exclusions: DiscoveryExclusions): Promise<void> {
  assertDiscoveryTarget(target, exclusions);
  if (target.includes('/') || isIP(target) !== 0) {
    return;
  }
  await resolveCheckedHost(target, address => {
    assertDiscoveryAddress(address);
    if (exclusions.overlaps(address)) {
      throw new Error(DISCOVERY_TARGET_REFUSED);
    }
  });
}
