// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import * as fs from 'fs';
import * as path from 'path';
import { assertConnectorTargets, CONNECTOR_TARGET_REFUSED, ConnectorTargetError } from '../connector-targets';

/** Names containing `inside` resolve privately, every other name publicly; nothing reaches the network. */
const mockLookups: string[] = [];
jest.mock('dns/promises', () => ({
  lookup: async (name: string) => {
    mockLookups.push(name);
    if (name.includes('unanswered')) return new Promise(() => undefined);
    if (name.includes('slow')) {
      return new Promise(done => setTimeout(done, 6000, [{ address: '93.184.216.34', family: 4 }]));
    }
    return [{ address: name.includes('inside') ? '10.0.0.5' : '93.184.216.34', family: 4 }];
  },
}));

const refused = (connection: unknown, options: unknown = {}, resourceConfigs: unknown = {}) =>
  expect(assertConnectorTargets(connection, options, resourceConfigs))
    .rejects.toThrow(new ConnectorTargetError().message);
const accepted = (connection: unknown, options: unknown = {}, resourceConfigs: unknown = {}) =>
  expect(assertConnectorTargets(connection, options, resourceConfigs)).resolves.toBeUndefined();

beforeEach(() => {
  mockLookups.length = 0;
});

it('refuses with one fixed message', () => {
  expect(new ConnectorTargetError().message).toBe(CONNECTOR_TARGET_REFUSED);
  expect(CONNECTOR_TARGET_REFUSED).toBe('Connector target refused');
});

const internal: Array<[string, string]> = [
  ['10.0.0.5', '10.0.0.5'],
  ['172.16.0.1', '172.16.0.1'],
  ['192.168.1.1', '192.168.1.1'],
  ['127.0.0.1', '127.0.0.1'],
  ['169.254.169.254', '169.254.169.254'],
  ['::1', '[::1]'],
  ['fc00::1', '[fc00::1]'],
  ['fe80::1', '[fe80::1]'],
  ['::ffff:10.0.0.5', '[::ffff:10.0.0.5]'],
  ['metadata.google.internal', 'metadata.google.internal'],
  ['kubernetes.default.svc', 'kubernetes.default.svc'],
  ['inside.example', 'inside.example'],
];

it.each(internal)('refuses %s bare or as a URL, wherever it names a target', async (bare, inUrl) => {
  const url = `https://${inUrl}:8443/api`;
  for (const value of [bare, url]) {
    await refused({ base_url: value });
    await refused({ host: value });
  }
  await refused({ note: url });
  await refused({}, { webhook: url });
  await refused({}, {}, { items: { sources: [{ endpoint: url }] } });
  await refused({}, {}, { items: url });
});

it('checks a datadog site and a zendesk subdomain as the host names they become', async () => {
  await refused({ site: 'inside.example' });
  await refused({ subdomain: 'inside' });
  mockLookups.length = 0;
  await accepted({ site: 'datadoghq.com', subdomain: 'acme' });
  expect(mockLookups.sort()).toEqual(['acme.zendesk.com', 'api.datadoghq.com']);
});

it.each([
  ['a backslash, which a URL parser reads as a slash', 'public.example\\instance'],
  ['a value that does not parse', 'public example'],
  ['a URL with no host', 'file:///etc/passwd'],
  ['a number', 42],
  ['an object', { url: 'https://public.example' }],
])('refuses an address field holding %s', async (_label, value) => {
  await refused({ server: value });
});

it('accepts public targets, empty address fields and values that are not targets', async () => {
  await accepted(
    { base_url: 'https://public.example/api', host: 'public.example:443', server_url: '', domain: null,
      filter: '10.0.0.5', query: 'see http://10.0.0.5 for details', password: 'test-password-1' },
    { cidr: '10.0.0.0/8', exclude: ['192.168.1.1', '::1', 'fc00::1'] },
    { items: { mapping: 'urn:example:items' } }
  );
});

it('accepts a GCP service account key and a kubeconfig that only contain URLs', async () => {
  const key = JSON.stringify({ type: 'service_account', project_id: 'test-project',
    token_uri: 'http://10.0.0.5/token', auth_uri: 'http://169.254.169.254/auth' }, null, 2);
  const kubeconfig = 'apiVersion: v1\nkind: Config\nclusters:\n- cluster:\n    server: https://10.0.0.5:6443\n  name: test\n';
  await accepted({ service_account_key: key, kubeconfig_content: kubeconfig }, { credentials: key });
  expect(mockLookups).toEqual([]);
});

it('refuses more than 32 distinct hosts before looking any of them up', async () => {
  const urls = (count: number) => Array.from({ length: count }, (_, index) => `https://h${index}.example/`);
  await refused({}, { urls: urls(33) });
  expect(mockLookups).toEqual([]);
  await accepted({}, { urls: urls(32), again: urls(32) });
  expect(mockLookups).toHaveLength(32);
});

it('walks a deeply nested document without overflowing the stack', async () => {
  let nested: unknown = 'http://10.0.0.5';
  for (let depth = 0; depth < 100_000; depth++) nested = { nested };
  await refused({}, nested);
});

/**
 * Every connection field a manifest declares that names a host must be checked as an address: a value
 * that is internal once used as a host is refused under it, though it is not a URL.
 */
it('knows every host field the connector manifests declare', async () => {
  const connectors = path.join(__dirname, '../../../../connectors');
  const declared = new Set<string>();
  for (const directory of fs.readdirSync(connectors)) {
    const file = path.join(connectors, directory, 'connector.json');
    if (!fs.existsSync(file)) continue;
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const field of [
      ...Object.keys(manifest.configuration_schema?.properties ?? {}),
      ...(manifest.authentication?.fields ?? []).map((entry: { name: string }) => entry.name),
      ...Object.keys(manifest.configuration?.schema?.properties ?? {}),
    ]) {
      if ((/url|host|domain|server|subdomain/i.test(field) || field === 'site')
        && !['site_code', 'site_id', 'host_groups'].includes(field)) declared.add(field);
    }
  }
  expect(declared.size).toBeGreaterThan(15);

  const unchecked: string[] = [];
  for (const field of declared) {
    const value = field === 'subdomain' ? 'inside' : 'inside.example';
    await assertConnectorTargets({ [field]: value }, {}, {}).then(() => unchecked.push(field), () => undefined);
  }
  expect(unchecked).toEqual([]);
});

it('refuses after 5 seconds in total when a name does not resolve', async () => {
  jest.useFakeTimers();
  try {
    let settled = false;
    const check = refused({ host: 'public.example' }, { a: 'https://unanswered.example' })
      .then(() => { settled = true; });
    await jest.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    await check;
  } finally {
    jest.useRealTimers();
  }
});

it('runs one lookup at a time and starts none after the deadline', async () => {
  jest.useFakeTimers();
  try {
    const names = [1, 2, 3, 4, 5].map(n => `https://slow${n}.example`);
    const check = refused({}, { names });
    await jest.advanceTimersByTimeAsync(20000);
    await check;
    expect(mockLookups).toHaveLength(1);
  } finally {
    jest.useRealTimers();
  }
});

describe('with internal addresses listed by the server operator', () => {
  const ENV = 'CMDB_CONNECTOR_INTERNAL_ALLOWLIST';
  const original = process.env[ENV];
  beforeEach(() => {
    process.env[ENV] = '10.0.0.5,fd12:3456::/48';
  });
  afterEach(() => {
    if (original === undefined) delete process.env[ENV];
    else process.env[ENV] = original;
  });

  it('accepts a listed address, bare, in a URL and by name', async () => {
    await accepted(
      { host: '10.0.0.5', server: 'fd12:3456::1', base_url: 'https://inside.example:8443' },
      { webhook: 'https://[fd12:3456::1]/hook' },
      { items: { endpoint: 'http://10.0.0.5/items' } }
    );
  });

  it('refuses an unlisted neighbour and a never allowed address', async () => {
    for (const url of ['http://10.0.0.6', 'http://[fd12:3457::1]', 'http://127.0.0.1', 'http://169.254.169.254']) {
      await refused({ base_url: url });
      await refused({}, { webhook: url });
    }
  });
});
