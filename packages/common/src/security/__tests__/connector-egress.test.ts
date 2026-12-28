// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-4190: connectors reach an internal address only when the server operator listed it. The real
 * policy and the real connector clients run; DNS answers come from a table. A private address cannot be
 * dialled from a test, so each client is observed at the `net` boundary and sent to a loopback listener.
 */

import { lookup } from 'dns/promises';
import http from 'http';
import net from 'net';

import { createCheckedSocketConnector, createConnectorHttpClient }
  from '../../../../integration-framework/src/core/guarded-http';
import { logger } from '../../utils/logger';
import { connectConnectorHost, resolveConnectorHost } from '../connector-egress';
import { CONNECTOR_TARGET_REFUSED, assertConnectorTargets } from '../connector-targets';
import {
  DISCOVERY_TARGET_REFUSED, assertDiscoveryAddress, assertDiscoveryRange,
  connectDiscoveryHost, resolveDiscoveryHost,
} from '../discovery-egress';

jest.mock('dns/promises', () => ({ lookup: jest.fn() }));

const ENV = 'CMDB_CONNECTOR_INTERNAL_ALLOWLIST';
const original = process.env[ENV];
const list = (value: string | undefined): void => {
  if (value === undefined) delete process.env[ENV];
  else process.env[ENV] = value;
};

/** Name to the answers of successive lookups; the last one repeats. */
let answers: Record<string, string[][]> = {};
const lookups: string[] = [];

beforeEach(() => {
  list(undefined);
  answers = {};
  lookups.length = 0;
  (lookup as unknown as jest.Mock).mockImplementation(async (host: string) => {
    lookups.push(host);
    const sequence = answers[host];
    if (!sequence) throw new Error('ENOTFOUND');
    const answer = sequence.length > 1 ? sequence.shift()! : sequence[0]!;
    return answer.map(address => ({ address, family: net.isIP(address) }));
  });
});
afterAll(() => list(original));

/** Both halves of the check, for an address given literally. */
async function refused(address: string): Promise<void> {
  await expect(resolveConnectorHost(address)).rejects.toThrow(DISCOVERY_TARGET_REFUSED);
  await expect(connectConnectorHost(address, address)).rejects.toThrow(DISCOVERY_TARGET_REFUSED);
}
async function accepted(address: string): Promise<void> {
  await expect(resolveConnectorHost(address)).resolves.toBe(address);
  await expect(connectConnectorHost(address, address)).resolves.toBe(address);
}

const internal = [
  '10.0.0.0', '10.255.255.255', '172.16.0.0', '172.31.255.255', '192.168.0.0', '192.168.255.255',
  '100.64.0.0', '100.127.255.255', 'fc00::1', 'fd12:3456::5', 'fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
];

it.each([undefined, '', '   ', ' , ,'])('allows no internal address when the list is %j', async value => {
  list(value);
  for (const address of internal) await refused(address);
  await accepted('93.184.216.34');
});

it.each(internal)('accepts %s when it is listed', async address => {
  list(address);
  await accepted(address);
});

it('accepts what a listed range or address covers and refuses its neighbours', async () => {
  list(' 10.99.0.0/16 , ,192.168.5.10,, fd12:3456::/48,');
  for (const address of ['10.99.0.0', '10.99.255.255', '192.168.5.10', 'fd12:3456::1']) await accepted(address);
  for (const address of ['10.98.255.255', '10.100.0.0', '192.168.5.9', '192.168.5.11', 'fd12:3457::1']) {
    await refused(address);
  }
});

it('leaves public addresses as they were, listed or not', async () => {
  list('10.99.0.0/16');
  await accepted('93.184.216.34');
  await accepted('2600:1f18::1');
});

/** Refused listed by itself, under a list of everything, and as the DNS answer for a name. */
async function refusedWhenListed(rows: Array<[string, string]>): Promise<void> {
  for (const [label, address] of rows) {
    for (const value of [address, '0.0.0.0/0,::/0']) {
      list(value);
      await refused(address);
    }
    answers[`${label}.example`] = [[address]];
    await expect(resolveConnectorHost(`${label}.example`)).rejects.toThrow(DISCOVERY_TARGET_REFUSED);
  }
}

it('refuses loopback, link-local and cloud metadata addresses even when listed', async () => {
  await refusedWhenListed([
    ['ipv4-loopback', '127.0.0.1'],
    ['ipv6-loopback', '::1'],
    ['ipv4-unspecified', '0.0.0.0'],
    ['ipv6-unspecified', '::'],
    ['ipv4-link-local-metadata', '169.254.169.254'],
    ['ipv6-link-local', 'fe80::1'],
    ['ipv4-mapped-private', '::ffff:10.0.0.1'],
    ['ipv4-mapped-private-in-hex', '::ffff:a00:1'],
    ['ipv4-multicast', '224.0.0.1'],
    ['ipv6-multicast', 'ff02::1'],
    ['ipv4-reserved', '240.0.0.1'],
    ['ietf-protocol-assignment', '192.0.0.192'],
    ['azure-platform', '168.63.129.16'],
    ['alibaba-metadata', '100.100.100.200'],
    ['aws-instance-metadata', 'fd00:ec2::254'],
    ['google-cloud-metadata', 'fd20:ce::254'],
    ['google-in-another-spelling', 'FD20:00CE:0000::0254'],
  ]);
});

it('refuses the EKS, Oracle and Scaleway credential endpoints even when listed', async () => {
  await refusedWhenListed([
    ['aws-eks-pod-credentials', 'fd00:ec2::23'],
    ['eks-in-another-spelling', 'fd00:0ec2:0:0:0:0:0:0023'],
    ['oracle-metadata', 'fd00:c1::a9fe:a9fe'],
    ['scaleway-metadata', 'fd00:42::42'],
  ]);
});

it('accepts the neighbour of a metadata address listed the same way', async () => {
  for (const value of ['fd00:ec2::24', '0.0.0.0/0,::/0']) {
    list(value);
    await accepted('fd00:ec2::24');
  }
});

it.each(['fd12:3456::5%eth0', '2600:1f18::1%eth0'])('refuses the zone id address %s', async address => {
  list('fc00::/7');
  await expect(connectConnectorHost(address, address)).rejects.toThrow(DISCOVERY_TARGET_REFUSED);
  answers['appliance.example'] = [[address]];
  await expect(resolveConnectorHost('appliance.example')).rejects.toThrow(DISCOVERY_TARGET_REFUSED);
});

it.each(['::/0', '::ffff:10.0.0.0/104', '::ffff:10.0.0.5'])(
  'never opens an IPv4 address through the IPv6 entry %s',
  async value => {
    list(value);
    await refused('10.0.0.5');
    await refused('::ffff:10.0.0.5');
  }
);

it.each([
  'not-an-address', 'appliance.example', '10.0.0', '010.0.0.5', '10.0.0.0/33', 'fd00::/129', '10.0.0.5/',
  '10.0.0.0/08', '10.0.0.0/+8', '10.0.0.0/8/8', 'fd00::5%eth0', 'fd00::/7%eth0',
])('empties the whole list for the item %s and logs one line that names no value', async item => {
  const log = jest.spyOn(logger, 'error').mockImplementation(() => logger);
  list(`10.99.0.5,${item},fd12:3456::5`);
  await refused('10.99.0.5');
  await refused('fd12:3456::5');
  expect(log).toHaveBeenCalledTimes(1);
  const line = JSON.stringify(log.mock.calls[0]);
  for (const value of ['10.99', 'fd12', item]) expect(line).not.toContain(value);
});

it('accepts a listed name only when every DNS answer passes', async () => {
  list('10.99.0.0/16,fd12:3456::/48');
  answers['appliance.example'] = [['10.99.0.5', 'fd12:3456::5']];
  await expect(resolveConnectorHost('appliance.example')).resolves.toBe('10.99.0.5');
  for (const other of ['10.100.0.5', '127.0.0.1', 'fd00:ec2::254']) {
    answers['appliance.example'] = [['10.99.0.5', other]];
    await expect(resolveConnectorHost('appliance.example')).rejects.toThrow(DISCOVERY_TARGET_REFUSED);
  }
});

it('rechecks a name at connect time against the address it resolves to then', async () => {
  list('10.99.0.0/16');
  answers['appliance.example'] = [['10.99.0.5'], ['10.99.0.5'], ['10.100.0.5']];
  const pinned = await resolveConnectorHost('appliance.example');
  await expect(connectConnectorHost('appliance.example', pinned)).resolves.toBe('10.99.0.5');
  await expect(connectConnectorHost('appliance.example', pinned)).rejects.toThrow(DISCOVERY_TARGET_REFUSED);
});

it.each(['db.example.com', 'redis', 'appliance.internal', 'appliance.local', 'appliance.svc', 'a.localhost'])(
  'refuses the name %s even when its address is listed',
  async name => {
    list('10.99.0.0/16');
    answers[name] = [['10.99.0.5']];
    await expect(resolveConnectorHost(name)).rejects.toThrow(DISCOVERY_TARGET_REFUSED);
    expect(lookups).toEqual([]);
  }
);

it('does not change discovery egress: a listed address stays refused there', async () => {
  list('0.0.0.0/0,::/0');
  for (const address of ['10.99.0.5', 'fd12:3456::5']) {
    expect(() => assertDiscoveryAddress(address)).toThrow(DISCOVERY_TARGET_REFUSED);
    expect(() => assertDiscoveryRange(address)).toThrow(DISCOVERY_TARGET_REFUSED);
    await expect(resolveDiscoveryHost(address)).rejects.toThrow(DISCOVERY_TARGET_REFUSED);
    await expect(connectDiscoveryHost(address, address)).rejects.toThrow(DISCOVERY_TARGET_REFUSED);
    answers['appliance.example'] = [[address]];
    await expect(resolveDiscoveryHost('appliance.example')).rejects.toThrow(DISCOVERY_TARGET_REFUSED);
  }
});

describe('the connector clients at connect time', () => {
  let server: http.Server;
  let port: number;
  const sockets = new Set<net.Socket>();
  const requests: string[] = [];

  beforeEach(async () => {
    requests.length = 0;
    server = http.createServer((request, response) => {
      requests.push(request.url!);
      response.end('ok');
    });
    server.on('connection', socket => sockets.add(socket));
    await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready));
    port = (server.address() as net.AddressInfo).port;
  });
  afterEach(async () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise(done => server.close(done));
  });

  /**
   * Records the address each HTTP socket would dial, after the client's own checks (its `lookup` for a
   * name), and sends the socket to the listener. Call before creating the client.
   */
  function observeHttpDials(): string[] {
    const dialled: string[] = [];
    const redirect = (options: any): net.Socket => {
      if (net.isIP(options.host) !== 0) {
        dialled.push(options.host);
        return net.connect({ host: '127.0.0.1', port });
      }
      const checkedLookup: net.LookupFunction = (name, lookupOptions, callback) => {
        options.lookup(name, lookupOptions, (error: Error | null, result: any) => {
          if (error) return callback(error, '', 0);
          const all = Array.isArray(result);
          dialled.push(all ? result[0].address : result);
          if (all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
          else callback(null, '127.0.0.1', 4);
        });
      };
      return net.connect({ host: options.host, port, lookup: checkedLookup });
    };
    jest.spyOn(http.Agent.prototype as any, 'createConnection').mockImplementation(redirect as never);
    return dialled;
  }

  it('reach a listed appliance saved by name, and refuse its unlisted neighbour', async () => {
    list('10.99.0.5');
    answers['appliance.example'] = [['10.99.0.5']];
    answers['neighbour.example'] = [['10.99.0.6']];
    const dialled = observeHttpDials();

    await expect(assertConnectorTargets({ base_url: 'http://appliance.example' }, {}, {})).resolves.toBeUndefined();
    await expect(createConnectorHttpClient({}).get('http://appliance.example/items'))
      .resolves.toMatchObject({ data: 'ok' });
    await expect(assertConnectorTargets({ base_url: 'http://neighbour.example' }, {}, {}))
      .rejects.toThrow(CONNECTOR_TARGET_REFUSED);
    await expect(createConnectorHttpClient({}).get('http://neighbour.example/items'))
      .rejects.toThrow(DISCOVERY_TARGET_REFUSED);
    expect(dialled).toEqual(['10.99.0.5']);
  });

  it.each([
    ['a listed IPv4 literal', '10.99.0.5', '10.99.0.5'],
    ['a listed IPv6 literal', '[fd12:3456::5]', 'fd12:3456::5'],
    ['a name with a listed IPv4 answer', 'appliance.example', '10.99.0.5'],
    ['a name with a listed IPv6 answer', 'appliance6.example', 'fd12:3456::5'],
  ])('send an HTTP request to %s', async (_label, host, address) => {
    list('10.99.0.0/16,fd12:3456::/48');
    answers['appliance.example'] = [['10.99.0.5']];
    answers['appliance6.example'] = [['fd12:3456::5']];
    const dialled = observeHttpDials();

    await expect(createConnectorHttpClient({}).get(`http://${host}/items`)).resolves.toMatchObject({ data: 'ok' });
    expect(dialled).toEqual([address]);
    expect(requests).toEqual(['/items']);
  });

  it.each(['10.100.0.5', '[fd12:3457::5]', '127.0.0.1', '[fd00:ec2::23]'])(
    'refuse an HTTP request to the unlisted or never allowed literal %s',
    async host => {
      list('10.99.0.0/16,fd12:3456::/48,fd00:ec2::23,127.0.0.1');
      const dialled = observeHttpDials();

      await expect(createConnectorHttpClient({}).get(`http://${host}/`)).rejects.toThrow(DISCOVERY_TARGET_REFUSED);
      expect(dialled).toEqual([]);
    }
  );

  it.each([
    ['literal', '10.99.0.5', '10.99.0.5'],
    ['name', 'appliance.example', 'fd12:3456::5'],
  ])('open a TCP socket to a listed %s', async (_label, host, address) => {
    list('10.99.0.0/16,fd12:3456::/48');
    answers['appliance.example'] = [['fd12:3456::5']];
    const dialled: string[] = [];
    const real = net.connect;
    jest.spyOn(net, 'connect').mockImplementation(((options: net.TcpNetConnectOpts) => {
      dialled.push(options.host!);
      return real({ host: '127.0.0.1', port });
    }) as never);

    const checked = await createCheckedSocketConnector(host, 1433);
    expect(checked.address).toBe(address);
    (await checked.connect()).destroy();
    expect(dialled).toEqual([address]);
  });

  it('refuse a name that resolved inside the list at save and resolves outside it at connect', async () => {
    list('10.99.0.0/16');
    answers['appliance.example'] = [['10.99.0.5'], ['10.100.0.5']];
    await expect(assertConnectorTargets({ base_url: 'http://appliance.example' }, {}, {})).resolves.toBeUndefined();
    const dialled = observeHttpDials();

    await expect(createConnectorHttpClient({}).get('http://appliance.example/'))
      .rejects.toThrow(DISCOVERY_TARGET_REFUSED);
    await expect(createCheckedSocketConnector('appliance.example', 1433)).rejects.toThrow(DISCOVERY_TARGET_REFUSED);
    expect(dialled).toEqual([]);
    expect(requests).toEqual([]);
  });
});
