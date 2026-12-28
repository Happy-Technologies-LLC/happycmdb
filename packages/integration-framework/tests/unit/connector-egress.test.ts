// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-4189: connectors connect only to addresses that pass the discovery egress rule at the moment of
 * connecting. The real policy, the real shared client, the real connectors and the real `mssql` and
 * `tedious` libraries run; DNS answers come from a table. A fixture "public" address cannot be dialled
 * from a test, so after the real check passes it, the socket is pointed at a loopback listener.
 */

import { execFileSync } from 'child_process';
import dns from 'dns';
import { lookup as resolve } from 'dns/promises';
import * as fs from 'fs';
import * as http from 'http';
import https from 'https';
import net from 'net';
import * as os from 'os';
import * as path from 'path';
import sql from 'mssql';

import { assertConnectorTargets } from '@cmdb/common';

import DatadogConnector from '../../../connectors/datadog/src/index';
import DefenderConnector from '../../../connectors/defender/src/index';
import DynatraceConnector from '../../../connectors/dynatrace/src/index';
import * as dynatraceMetadata from '../../../connectors/dynatrace/connector.json';
import InfobloxConnector from '../../../connectors/infoblox/src/index';
import IntuneConnector from '../../../connectors/intune/src/index';
import SccmConnector from '../../../connectors/sccm/src/index';
import { createConnectorHttpClient } from '../../src/core/guarded-http';
import { getIntegrationManager } from '../../src/core/integration-manager';
import { getConnectorRegistry } from '../../src/registry/connector-registry';

jest.mock('dns/promises', () => ({ lookup: jest.fn() }));

const mockChecked: Array<[string, string]> = [];
let mockRedirectFixtures = true;
jest.mock('@cmdb/common', () => {
  const actual = jest.requireActual('@cmdb/common');
  return {
    ...actual,
    connectDiscoveryHost: async (host: string, pinned: string) => {
      mockChecked.push([host, pinned]);
      const address: string = await actual.connectDiscoveryHost(host, pinned);
      return mockRedirectFixtures && address.startsWith('93.184.216.') ? '127.0.0.1' : address;
    },
  };
});

const ORG = '10000000-0000-4000-8000-000000000001';
const CONFIG = '20000000-0000-4000-8000-000000000001';
let mockStored: Record<string, unknown> = {};
const mockRunStatuses: string[] = [];
jest.mock('@cmdb/database', () => ({
  getPostgresClient: () => ({
    query: async (statement: string, params: unknown[]) => {
      if (statement.startsWith('SELECT * FROM connector_configurations')) return { rows: [mockStored] };
      if (statement.includes('UPDATE connector_run_history')) mockRunStatuses.push(String(params[3]));
      return { rows: [{ id: 'test-run' }] };
    },
  }),
}));
jest.mock('@cmdb/event-processor', () => ({ getEventProducer: () => ({ emit: async () => undefined }), EventType: {} }));

const mockScheduled: Array<() => Promise<void>> = [];
jest.mock('node-cron', () => ({
  validate: () => true,
  schedule: (_expression: string, task: () => Promise<void>) => {
    mockScheduled.push(task);
    return { stop: () => undefined };
  },
}));

const PUBLIC = '93.184.216.34';
/** Name to the answers of successive lookups; the last one repeats. */
let answers: Record<string, string[][]> = {};
const lookups: string[] = [];

interface Listener {
  port: number;
  connections: number;
  requests: string[];
  close(): Promise<void>;
}
const open: Listener[] = [];

async function track(server: net.Server): Promise<Listener> {
  const sockets = new Set<net.Socket>();
  const listener: Listener = {
    port: 0,
    connections: 0,
    requests: [],
    close: () => new Promise(done => {
      for (const socket of sockets) socket.destroy();
      server.close(() => done());
    }),
  };
  server.on('connection', socket => {
    listener.connections += 1;
    sockets.add(socket);
  });
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready));
  listener.port = (server.address() as net.AddressInfo).port;
  open.push(listener);
  return listener;
}

async function web(
  handler: (request: http.IncomingMessage, response: http.ServerResponse) => void = (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"ok":true}');
  }
): Promise<Listener> {
  let listener: Listener | undefined;
  const server = http.createServer((request, response) => {
    listener!.requests.push(request.url!);
    handler(request, response);
  });
  listener = await track(server);
  return listener;
}

const config = (type: string, connection: Record<string, unknown>) =>
  ({ name: 'test', type, enabled: true, connection });

beforeEach(() => {
  answers = {};
  lookups.length = 0;
  mockChecked.length = 0;
  mockRunStatuses.length = 0;
  mockScheduled.length = 0;
  mockRedirectFixtures = true;
  (resolve as unknown as jest.Mock).mockImplementation(async (host: string) => {
    lookups.push(host);
    const sequence = answers[host];
    if (!sequence) throw new Error('ENOTFOUND');
    const answer = sequence.length > 1 ? sequence.shift()! : sequence[0]!;
    return answer.map(address => ({ address, family: net.isIP(address) }));
  });
  // What a client without the checked lookup would get: the system resolver, pointing inside.
  jest.spyOn(dns, 'lookup').mockImplementation(((_host: string, options: any, callback: any) => {
    const done = typeof options === 'function' ? options : callback;
    if (options?.all) done(null, [{ address: '127.0.0.1', family: 4 }]);
    else done(null, '127.0.0.1', 4);
  }) as never);
});

afterEach(async () => {
  await Promise.all(open.splice(0).map(listener => listener.close()));
});

describe('a name that was public when saved and is private when connecting', () => {
  let target: Listener;
  beforeEach(async () => {
    target = await web();
    getConnectorRegistry().registerConnector(dynatraceMetadata as never, DynatraceConnector as never);
    const connection = { environment_url: `http://rebind.example:${target.port}`, api_token: 'test-token' };
    answers['rebind.example'] = [[PUBLIC]];
    await assertConnectorTargets(connection, {}, {});
    mockStored = {
      id: CONFIG, organization_id: ORG, name: 'test', connector_type: 'dynatrace', enabled: true,
      schedule_enabled: true, schedule: '* * * * *', connection, options: {},
    };
    lookups.length = 0;
  });

  const scheduledRun = async () => {
    await getIntegrationManager().registerConnector({
      id: CONFIG, organizationId: ORG, enabled: true, schedule_enabled: true, schedule: '* * * * *',
    });
    await mockScheduled[0]!();
    await getIntegrationManager().unregisterConnector(CONFIG);
  };

  it('is reached while it stays public (control for the refusals below)', async () => {
    await expect(getIntegrationManager().testConnector(CONFIG, ORG)).resolves.toEqual({ success: true });
    await getIntegrationManager().runConnector(CONFIG, ORG);
    expect(target.requests.length).toBeGreaterThan(1);
    expect(mockRunStatuses).toEqual(['completed']);
  });

  it('still records a run as completed when resources fail for an ordinary reason', async () => {
    const broken = await web((_request, response) => {
      response.writeHead(500);
      response.end();
    });
    mockStored = { ...mockStored, connection: { environment_url: `http://rebind.example:${broken.port}`, api_token: 'test-token' } };

    await getIntegrationManager().runConnector(CONFIG, ORG);
    expect(broken.requests.length).toBeGreaterThan(0);
    expect(mockRunStatuses).toEqual(['completed']);
  });

  /** One entity for every request: each of the four default resources extracts one record. */
  const entities = () => web((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ entities: [{ entityId: 'HOST-1', displayName: 'host-1', type: 'HOST' }] }));
  });

  /** Stores a connection to `target`; the second lookup of the run does `second`, the others succeed. */
  const failSecondLookup = (target: Listener, second: () => Promise<unknown>) => {
    mockStored = { ...mockStored, connection: { environment_url: `http://rebind.example:${target.port}`, api_token: 'test-token' } };
    const lookup = resolve as unknown as jest.Mock;
    const answer = lookup.getMockImplementation()!;
    lookup.mockImplementationOnce(answer).mockImplementationOnce(second);
  };

  it('records a run as completed, with its counters, when one DNS lookup fails', async () => {
    const target = await entities();
    failSecondLookup(target, async () => {
      throw Object.assign(new Error('getaddrinfo EAI_AGAIN rebind.example'), { code: 'EAI_AGAIN' });
    });

    await expect(getIntegrationManager().runConnector(CONFIG, ORG)).resolves.toMatchObject({
      status: 'completed', records_extracted: 3, records_transformed: 3, records_failed: 0,
    });
    expect(target.requests).toHaveLength(3);
    expect(mockRunStatuses).toEqual(['completed']);
  });

  it('records the same run as failed when that lookup answers with a refused address', async () => {
    const target = await entities();
    failSecondLookup(target, async () => [{ address: '10.0.0.5', family: 4 }]);

    await expect(getIntegrationManager().runConnector(CONFIG, ORG)).rejects.toThrow('CONNECTOR_RUN_FAILED');
    expect(target.requests).toHaveLength(3);
    expect(mockRunStatuses).toEqual(['failed']);
  });

  it('refuses Test, Run and a scheduled run, records both runs as failed and opens no connection', async () => {
    answers['rebind.example'] = [['127.0.0.1']];

    await expect(getIntegrationManager().testConnector(CONFIG, ORG)).resolves.toEqual({ success: false });
    expect(lookups).toEqual(['rebind.example']);

    await expect(getIntegrationManager().runConnector(CONFIG, ORG)).rejects.toThrow('CONNECTOR_RUN_FAILED');
    const afterRun = lookups.length;
    expect(afterRun).toBeGreaterThan(1);

    await scheduledRun();
    expect(lookups.length).toBeGreaterThan(afterRun);
    expect(mockRunStatuses).toEqual(['failed', 'failed']);
    expect(target.connections).toBe(0);
  });
});

describe('connector HTTP client', () => {
  it('refuses a name when any one of its DNS answers is private', async () => {
    const target = await web();
    answers['mixed.example'] = [[PUBLIC, '10.0.0.5']];

    await expect(createConnectorHttpClient({}).get(`http://mixed.example:${target.port}/`))
      .rejects.toThrow('Discovery target refused');
    expect(target.connections).toBe(0);
  });

  it('refuses a stored literal private address at run time with no connection', async () => {
    for (const scheme of ['http', 'https']) {
      const target = await web();
      const connector = new DynatraceConnector(config('dynatrace', {
        environment_url: `${scheme}://127.0.0.1:${target.port}`, api_token: 'test-token',
      }));

      await expect(connector.testConnection()).resolves.toMatchObject({ success: false });
      await expect(createConnectorHttpClient({}).get(`${scheme}://127.0.0.1:${target.port}/`))
        .rejects.toThrow('Discovery target refused');
      expect(target.connections).toBe(0);
    }
  });

  it('does not follow a redirect to a blocked address or to another host', async () => {
    const second = await web();
    const first = await web((request, response) => {
      const location = request.url === '/inside'
        ? `http://127.0.0.1:${second.port}/`
        : `http://other.example:${second.port}/`;
      response.writeHead(302, { Location: location });
      response.end();
    });
    answers['public.example'] = [[PUBLIC]];
    answers['other.example'] = [[PUBLIC]];
    const client = createConnectorHttpClient({ baseURL: `http://public.example:${first.port}` });

    for (const route of ['/inside', '/elsewhere']) {
      await expect(client.get(route)).rejects.toMatchObject({ response: { status: 302 } });
    }
    expect(second.connections).toBe(0);
  });

  it('ignores environment proxies', async () => {
    const target = await web();
    const proxy = await web();
    answers['public.example'] = [[PUBLIC]];
    answers['proxy.example'] = [[PUBLIC]];
    const saved = { ...process.env };
    process.env['HTTP_PROXY'] = process.env['http_proxy'] = `http://proxy.example:${proxy.port}`;
    delete process.env['NO_PROXY'];
    delete process.env['no_proxy'];
    try {
      await createConnectorHttpClient({}).get(`http://public.example:${target.port}/direct`);
    } finally {
      process.env = saved;
    }
    expect(target.requests).toEqual(['/direct']);
    expect(proxy.connections).toBe(0);
  });

  it('accepts a response over 1 MiB and refuses one over 32 MiB', async () => {
    const target = await web((request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      response.end(Buffer.alloc(Number(request.url!.slice(1)), 'a'));
    });
    answers['public.example'] = [[PUBLIC]];
    const client = createConnectorHttpClient({ baseURL: `http://public.example:${target.port}` });
    const page = 2 * 1024 * 1024;

    expect((await client.get<string>(`/${page}`)).data).toHaveLength(page);
    await expect(client.get(`/${32 * 1024 * 1024 + 1}`)).rejects.toThrow(/maxContentLength/);
  });

  it('cannot be talked out of its checks by the caller config', async () => {
    const second = await web();
    const first = await web((_request, response) => {
      response.writeHead(302, { Location: `http://public.example:${second.port}/` });
      response.end();
    });
    const proxy = await web();
    answers['public.example'] = [[PUBLIC]];
    answers['inside.example'] = [['10.0.0.5']];
    const client = createConnectorHttpClient({
      httpAgent: new http.Agent(),
      httpsAgent: new https.Agent(),
      proxy: { protocol: 'http', host: 'public.example', port: proxy.port },
      maxRedirects: 5,
      maxContentLength: -1,
      adapter: 'fetch',
      transport: http,
      httpVersion: 2,
    });

    await expect(client.get(`http://inside.example:${second.port}/`)).rejects.toThrow('Discovery target refused');
    await expect(client.get(`http://public.example:${first.port}/`)).rejects.toMatchObject({ response: { status: 302 } });
    expect(second.connections).toBe(0);
    expect(proxy.connections).toBe(0);
    expect(client.defaults.maxContentLength).toBe(32 * 1024 * 1024);
  });

  it.each([true, false])(
    'connects to a name whose public answer rotates, checking the address it resolved (autoSelectFamily %s)',
    async autoSelectFamily => {
      const previous = net.getDefaultAutoSelectFamily();
      const target = await web();
      answers['rotating.example'] = [['93.184.216.1'], ['93.184.216.2']];
      net.setDefaultAutoSelectFamily(autoSelectFamily);
      try {
        await createConnectorHttpClient({}).get(`http://rotating.example:${target.port}/`);
      } finally {
        net.setDefaultAutoSelectFamily(previous);
      }
      expect(mockChecked).toEqual([['93.184.216.1', '93.184.216.1']]);
      expect(lookups).toEqual(['rotating.example']);
      expect(target.requests).toEqual(['/']);
    }
  );
});

describe('a public target', () => {
  let dir: string;
  let certFile: string;
  let secure: Listener;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmdb-connector-egress-'));
    certFile = path.join(dir, 'appliance.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-keyout', path.join(dir, 'appliance.key'), '-out', certFile, '-subj', '/CN=appliance.example',
      '-addext', 'subjectAltName=DNS:appliance.example'], { stdio: 'ignore' });
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  beforeEach(async () => {
    secure = await track(https.createServer(
      { key: fs.readFileSync(path.join(dir, 'appliance.key')), cert: fs.readFileSync(certFile) },
      (_request, response) => response.end('{}')
    ));
    answers['appliance.example'] = [[PUBLIC]];
  });
  const test = (url: string, extra: Record<string, unknown> = {}) => new InfobloxConnector(config('infoblox', {
    grid_master_url: url, username: 'test-user', password: 'test-password-1', ...extra,
  })).testConnection();

  it('works without a CA bundle', async () => {
    const plain = await web();
    await expect(test(`http://appliance.example:${plain.port}`)).resolves.toMatchObject({ success: true });
  });

  it('works over TLS with a CA bundle and is still verified without one', async () => {
    const url = `https://appliance.example:${secure.port}`;
    await expect(test(url)).resolves.toMatchObject({ success: false });
    await expect(test(url, { ca_bundle: certFile })).resolves.toMatchObject({ success: true });
    await expect(test(url, { verify_ssl: false })).resolves.toMatchObject({ success: true });
  });

  it('verifies the certificate for a connector that passes no TLS options', async () => {
    await expect(createConnectorHttpClient({}).get(`https://appliance.example:${secure.port}`))
      .rejects.toMatchObject({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  });
});

describe('values placed into a host name or token URL', () => {
  it.each(['evil.example/path', 'evil.example#', 'user@10.0.0.5', 'localhost', 'evil.example\\x'])(
    'refuses the datadog site %s',
    site => {
      expect(() => new DatadogConnector(config('datadog', { site, api_key: 'test-key', app_key: 'test-app' })))
        .toThrow('Discovery target refused');
    }
  );

  const tenantConnectors = [
    ['defender', DefenderConnector],
    ['intune', IntuneConnector],
  ] as const;
  const credentials = (tenant_id: unknown) =>
    ({ tenant_id, client_id: 'test-client', client_secret: 'test-secret' });

  it('sends defender and intune token requests to login.microsoftonline.com only', async () => {
    const real = https.request;
    const requested: string[] = [];
    jest.spyOn(https, 'request').mockImplementation(((options: any, ...rest: any[]) => {
      requested.push(`${options.hostname}${options.path}`);
      return (real as any).call(https, options, ...rest);
    }) as never);
    answers['login.microsoftonline.com'] = [['10.0.0.5']];

    for (const [type, Connector] of tenantConnectors) {
      requested.length = 0;
      lookups.length = 0;
      await expect(new Connector(config(type, credentials('contoso.onmicrosoft.com'))).initialize())
        .rejects.toThrow();
      expect(requested).toEqual(['login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token']);
      expect(lookups).toEqual(['login.microsoftonline.com']);
    }
  });

  it.each(tenantConnectors)('%s refuses a tenant that is not a tenant id or domain', (type, Connector) => {
    for (const tenant of ['a/../../x', 'contoso.example?x=1', 'contoso.example#', 'a%2Fb', '', 42]) {
      expect(() => new Connector(config(type, credentials(tenant)))).toThrow('Invalid tenant_id');
    }
  });
});

/** The connection code below the availability switch. */
class EnabledSccmConnector extends SccmConnector {
  protected override requireAvailable(): void {}
}

describe('SCCM', () => {
  // These cases observe and redirect at `net.connect`, so the checked address stays as resolved.
  beforeEach(() => {
    mockRedirectFixtures = false;
  });
  const connection = (server: string) => ({
    server, database: 'CM_TEST', site_code: 'T01', username: 'test-user', password: 'test-password-1',
  });

  /** Accept a socket, record the first byte the driver sends, and hang up. */
  async function sqlServer(): Promise<Listener & { firstByte: Promise<number> }> {
    const server = net.createServer();
    const firstByte = new Promise<number>(seen => server.on('connection', socket => {
      socket.once('data', data => {
        seen(data[0]!);
        socket.destroy();
      });
    }));
    return Object.assign(await track(server), { firstByte });
  }

  /** Record every TCP target the process asks `net` for, and send the socket to `port` on loopback. */
  function redirect(port: number): Array<[string, number]> {
    const dialled: Array<[string, number]> = [];
    const real = net.connect;
    jest.spyOn(net, 'connect').mockImplementation(((options: net.TcpNetConnectOpts) => {
      dialled.push([options.host!, options.port]);
      return real({ host: '127.0.0.1', port });
    }) as never);
    return dialled;
  }

  it('the mssql library opens its socket through options.connector', async () => {
    const listener = await sqlServer();
    const pool = new sql.ConnectionPool({
      server: '192.0.2.1', port: 1433, user: 'test-user', password: 'test-password-1', connectionTimeout: 1000,
      options: {
        connector: () => new Promise<net.Socket>(done => {
          const socket = net.createConnection({ host: '127.0.0.1', port: listener.port }, () => done(socket));
        }),
      } as sql.IOptions,
    });

    await expect(pool.connect()).rejects.toThrow();
    await expect(listener.firstByte).resolves.toBe(0x12);
    await pool.close();
  });

  it('gives the pool the checked address and a connector that opens only that address', async () => {
    const listener = await sqlServer();
    const dialled = redirect(listener.port);
    answers['sccm.example'] = [[PUBLIC]];
    const connector = new EnabledSccmConnector(config('sccm', connection('sccm.example')));

    await expect(connector.initialize()).rejects.toThrow();
    await expect(listener.firstByte).resolves.toBe(0x12);
    const pool = (connector as any).connectionPool;
    expect(pool.config).toMatchObject({ server: PUBLIC, port: 1433, options: { serverName: 'sccm.example' } });
    expect(pool.config.options.instanceName).toBeUndefined();

    dialled.length = 0;
    // tedious hands the factory the routed server after a redirect; the factory takes no target.
    const socket: net.Socket = await pool.config.options.connector({ host: '10.0.0.5', port: 1433 });
    socket.destroy();
    expect(dialled).toEqual([[PUBLIC, 1433]]);
    expect(lookups).toEqual(['sccm.example']);
    await connector.cleanup();
  });

  it.each([
    ['a host\\instance value', 'sccm.example\\SQL01'],
    ['a name that resolves inside', 'inside.example'],
    ['a literal private address', '10.0.0.5'],
  ])('refuses %s without opening a connection', async (_label, server) => {
    const dialled = redirect(1);
    answers['sccm.example'] = [[PUBLIC]];
    answers['inside.example'] = [['10.0.0.5']];
    const connector = new EnabledSccmConnector(config('sccm', connection(server)));

    await expect(connector.initialize()).rejects.toThrow('Discovery target refused');
    await expect(connector.testConnection()).resolves.toMatchObject({ success: false });
    expect(dialled).toEqual([]);
  });
});
