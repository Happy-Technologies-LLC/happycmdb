// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { lookup } from 'dns/promises';
import {
  DISCOVERY_TARGET_REFUSED, assertDiscoveryAddress, assertDiscoveryHostname,
  assertDiscoveryRange, resolveDiscoveryHost, connectDiscoveryHost,
  assertDiscoveryDefinitionVolume, assertDiscoveryTarget, assertResolvedDiscoveryTarget, parseDiscoveryExclusions,
} from '../discovery-egress';

jest.mock('dns/promises', () => ({ lookup: jest.fn() }));
const mockedLookup = jest.mocked(lookup);

beforeEach(() => mockedLookup.mockReset());

it('refuses private, loopback, link-local, metadata, mapped IPv6 and platform names identically', () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.1.2', '192.168.1.1',
    '169.254.169.254', '100.100.100.200', '168.63.129.16', '::1', 'fc00::1',
    'fe80::1', '::ffff:127.0.0.1']) {
    expect(() => assertDiscoveryAddress(address)).toThrow(DISCOVERY_TARGET_REFUSED);
  }
  for (const name of ['postgres', 'redis.default.svc', 'neo4j', 'api-server',
    'metadata.google.internal', 'localhost', 'db.internal']) {
    expect(() => assertDiscoveryHostname(name)).toThrow(DISCOVERY_TARGET_REFUSED);
  }
  expect(mockedLookup).not.toHaveBeenCalled();
});

it('refuses absolute internal DNS names before resolving even when DNS could return a public IP', async () => {
  for (const name of ['foo.internal.', 'foo.local.', 'foo.svc.', 'foo.cluster.local.']) {
    await expect(resolveDiscoveryHost(name)).rejects.toThrow(DISCOVERY_TARGET_REFUSED);
  }
  expect(mockedLookup).not.toHaveBeenCalled();
  expect(() => assertDiscoveryHostname('public.example.')).not.toThrow();
});

it('refuses CIDRs with prohibited overlap, host lists and injected nmap syntax', () => {
  for (const range of ['0.0.0.0/0', '8.0.0.0/6', '10.0.0.0/8', '169.254.0.0/16',
    '192.168.1.0/24', 'fc00::/7', '8.8.8.8;touch /tmp/x', '8.8.8.8,127.0.0.1']) {
    expect(() => assertDiscoveryRange(range)).toThrow(DISCOVERY_TARGET_REFUSED);
  }
  expect(assertDiscoveryRange('8.8.8.0/24')).toBe('8.8.8.0/24');
  expect(assertDiscoveryRange('3001::1')).toBe('3001::1');
});

it('HAP-1079: execution refuses a public CIDR above 4,096 addresses', () => {
  for (const range of ['8.8.0.0/19', '8.0.0.0/8', '32.0.0.0/3']) {
    expect(() => assertDiscoveryRange(range)).toThrow(DISCOVERY_TARGET_REFUSED);
  }
  expect(assertDiscoveryRange('8.8.0.0/20')).toBe('8.8.0.0/20');
});

it('refuses DNS rebinding before connection instead of using the original hostname', async () => {
  mockedLookup.mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }] as never)
    .mockResolvedValueOnce([{ address: '10.0.0.3', family: 4 }] as never);
  const pinned = await resolveDiscoveryHost('public.example');
  expect(pinned).toBe('8.8.8.8');
  await expect(connectDiscoveryHost('public.example', pinned)).rejects.toThrow(DISCOVERY_TARGET_REFUSED);
  expect(mockedLookup).toHaveBeenCalledTimes(2);
});

it('rejects mixed public/private DNS answers before selecting any target', async () => {
  mockedLookup.mockResolvedValue([{ address: '8.8.8.8', family: 4 },
    { address: '169.254.169.254', family: 4 }] as never);
  await expect(resolveDiscoveryHost('public.example')).rejects.toThrow(DISCOVERY_TARGET_REFUSED);
});

it('HAP-4349: refuses definition targets that together exceed 1,024 addresses', () => {
  for (const targets of [['8.8.0.0/22'], ['8.8.0.0/23', '8.8.2.0/23'], ['3001::/118'], ['public.example', '8.8.4.4']]) {
    expect(() => assertDiscoveryDefinitionVolume(targets)).not.toThrow();
  }
  for (const targets of [['8.8.0.0/21'], ['8.8.0.0/22', '8.8.4.4'], ['3001::/117'], ['8.8.0.0/22', 'public.example']]) {
    expect(() => assertDiscoveryDefinitionVolume(targets)).toThrow(DISCOVERY_TARGET_REFUSED);
  }
});

it.each([
  undefined, '', '  ', 'nmap', 'example.com', '8.8.8.8,', ',8.8.8.8', '8.8.8.8,,9.9.9.9', '8.8.8.0/33', '2001:db8::/129',
  '8.8.8.0/', '8.8.8.0/-1', '8.8.8.0/024', '8.8.8.0/24/8', 'fe80::1%eth0', '8.8.8.8 9.9.9.9', '8.8.8.8;9.9.9.9',
  '9.9.9.0/24,nonsense',
])('HAP-4349: the exclusion list %j is invalid as a whole', value => {
  expect(parseDiscoveryExclusions(value)).toBeNull();
});

it('HAP-4349: refuses a target that shares any address with an exclusion', () => {
  const exclusions = parseDiscoveryExclusions(' 9.9.9.0/24, 8.8.4.4 ,2620:fe::/48')!;
  for (const target of ['9.9.9.9', '9.9.9.128/25', '9.9.8.0/23', '8.8.4.4', '8.8.4.0/24', '2620:fe::fe']) {
    expect(() => assertDiscoveryTarget(target, exclusions)).toThrow(DISCOVERY_TARGET_REFUSED);
    expect(() => assertDiscoveryTarget(target, null)).not.toThrow();
  }
  for (const target of ['9.9.10.0/24', '8.8.4.5', '8.8.8.8', '2606:4700:4700::1111', 'public.example']) {
    expect(() => assertDiscoveryTarget(target, exclusions)).not.toThrow();
  }
  // A range around a blocked address, and a platform name, are refused with or without a list.
  for (const target of ['168.63.128.0/20', '10.0.0.0/24', 'redis', '127.0.0.1']) {
    expect(() => assertDiscoveryTarget(target, null)).toThrow(DISCOVERY_TARGET_REFUSED);
  }
  expect(mockedLookup).not.toHaveBeenCalled();
});

it('HAP-4349: refuses a hostname when any DNS answer is excluded or not public', async () => {
  const exclusions = parseDiscoveryExclusions('9.9.9.0/24')!;
  const answer = (...addresses: string[]) =>
    mockedLookup.mockResolvedValueOnce(addresses.map(address => ({ address, family: 4 })) as never);
  for (const addresses of [['8.8.8.8', '9.9.9.9'], ['8.8.8.8', '10.0.0.3']]) {
    answer(...addresses);
    await expect(assertResolvedDiscoveryTarget('public.example', exclusions)).rejects.toThrow(DISCOVERY_TARGET_REFUSED);
  }
  answer('8.8.8.8', '1.1.1.1');
  await expect(assertResolvedDiscoveryTarget('public.example', exclusions)).resolves.toBeUndefined();
  await expect(assertResolvedDiscoveryTarget('8.8.8.0/24', exclusions)).resolves.toBeUndefined();
  expect(mockedLookup).toHaveBeenCalledTimes(3);
});
