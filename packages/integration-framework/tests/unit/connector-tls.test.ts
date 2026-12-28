// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3280 (PQC phase A): connectors verify the appliance certificate by default and trust a private
 * CA only through the per-connector `ca_bundle` option. Each case runs a real HTTPS server with a
 * self-signed certificate and drives the real connector against it.
 */

import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as https from 'https';
import { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';

import { logger } from '@cmdb/common';

import { buildConnectorHttpsAgent } from '../../src/core/tls';
import InfobloxConnector from '../../../connectors/infoblox/src/index';
import RubrikConnector from '../../../connectors/rubrik/src/index';
import TenableConnector from '../../../connectors/tenable/src/index';
import VeeamConnector from '../../../connectors/veeam/src/index';

// The connectors import the framework barrel, which pulls in @cmdb/database and opens a Redis client at
// load. These tests exercise TLS only, so keep that import side effect out of the process.
jest.mock('@cmdb/database', () => ({}));

// The appliance under test listens on loopback, which the egress rule refuses. The rule is replaced ONLY
// for that literal address in this transport test; connector-egress.test.ts exercises the real refusal.
jest.mock('@cmdb/common', () => {
  const actual = jest.requireActual('@cmdb/common');
  return {
    ...actual,
    connectDiscoveryHost: async (host: string, pinned: string) =>
      host === '127.0.0.1' ? pinned : actual.connectDiscoveryHost(host, pinned),
  };
});

/**
 * Run buildConnectorHttpsAgent({ ca_bundle: file }) in a child node process with a hard timeout, so a
 * regression that reads a device synchronously fails the test instead of hanging or OOM-ing jest.
 */
function runIsolated(file: string): 'threw' | 'returned' | 'timeout' {
  const ts = require('typescript') as typeof import('typescript');
  const source = fs.readFileSync(path.join(__dirname, '../../src/core/tls.ts'), 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText;
  const driver = `
    const Module = require('module');
    const m = new Module('tls-under-test');
    m.paths = Module._nodeModulePaths(process.cwd());
    const realRequire = (id) => (id === '@cmdb/common' ? { logger: { warn() {} } } : require(id));
    m.require = realRequire;
    m._compile(${JSON.stringify(js)}, 'tls-under-test.js');
    try { m.exports.buildConnectorHttpsAgent({ ca_bundle: process.argv[1] }, 'veeam'); process.stdout.write('returned'); }
    catch { process.stdout.write('threw'); }
  `;
  const r = spawnSync(process.execPath, ['-e', driver, file], { timeout: 10_000, killSignal: 'SIGKILL', encoding: 'utf8' });
  if (r.error || r.signal) return 'timeout';
  return r.stdout === 'threw' ? 'threw' : 'returned';
}

interface TestCert {
  certPem: string;
  keyPem: string;
  certFile: string;
}

let dir: string;
let serverCert: TestCert;
let otherCert: TestCert;
let server: https.Server;
let baseUrl: string;
let requestCount = 0;

function makeCert(name: string): TestCert {
  const keyFile = path.join(dir, `${name}.key`);
  const certFile = path.join(dir, `${name}.pem`);
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-keyout', keyFile, '-out', certFile,
      '-subj', `/CN=${name}`,
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    ],
    { stdio: 'ignore' }
  );
  return {
    certPem: fs.readFileSync(certFile, 'utf8'),
    keyPem: fs.readFileSync(keyFile, 'utf8'),
    certFile,
  };
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmdb-connector-tls-'));
  serverCert = makeCert('appliance');
  otherCert = makeCert('unrelated-ca');

  server = https.createServer({ key: serverCert.keyPem, cert: serverCert.certPem }, (req, res) => {
    requestCount += 1;
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-RestSvcSessionId': 'test-session-1' });
    res.end(JSON.stringify({ SessionId: 'test-session-1', name: 'appliance', version: '1' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  requestCount = 0;
});

type Build = (connection: Record<string, unknown>) => { testConnection(): Promise<{ success: boolean }> };

const connectors: Array<[string, Build]> = [
  [
    'infoblox',
    (c) => new InfobloxConnector({ name: 't', type: 'infoblox', enabled: true,
      connection: { grid_master_url: baseUrl, username: 'test-user', password: 'test-password-1', ...c } }),
  ],
  [
    'rubrik',
    (c) => new RubrikConnector({ name: 't', type: 'rubrik', enabled: true,
      connection: { cluster_url: baseUrl, username: 'test-user', password: 'test-password-1', ...c } }),
  ],
  [
    'tenable',
    (c) => new TenableConnector({ name: 't', type: 'tenable', enabled: true,
      connection: { api_url: baseUrl, access_key: 'test-access', secret_key: 'test-secret', ...c } }),
  ],
  [
    'veeam',
    (c) => new VeeamConnector({ name: 't', type: 'veeam', enabled: true,
      connection: { enterprise_manager_url: baseUrl, username: 'test-user', password: 'test-password-1', ...c } }),
  ],
];

describe.each(connectors)('%s connector TLS trust', (_name, build) => {
  it('rejects a self-signed server by default', async () => {
    const result = await build({}).testConnection();

    expect(result.success).toBe(false);
    expect(requestCount).toBe(0);
  });

  it('accepts the server when ca_bundle (PEM text) names its certificate', async () => {
    const result = await build({ ca_bundle: serverCert.certPem }).testConnection();

    expect(result.success).toBe(true);
    expect(requestCount).toBeGreaterThan(0);
  });

  it('accepts the server when ca_bundle is a PEM file path', async () => {
    const result = await build({ ca_bundle: serverCert.certFile }).testConnection();

    expect(result.success).toBe(true);
  });

  it('still rejects the server when ca_bundle names a different CA', async () => {
    const result = await build({ ca_bundle: otherCert.certPem }).testConnection();

    expect(result.success).toBe(false);
    expect(requestCount).toBe(0);
  });

  it('keeps verification on when verify_ssl is true', async () => {
    const result = await build({ verify_ssl: true }).testConnection();

    expect(result.success).toBe(false);
  });

  it('honours the explicit verify_ssl=false opt-out and warns', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

    const result = await build({ verify_ssl: false }).testConnection();

    expect(result.success).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('buildConnectorHttpsAgent', () => {
  it('fails closed on an unreadable ca_bundle path without echoing the path', () => {
    const missing = path.join(dir, 'secret-location', 'missing.pem');

    let message = '';
    try {
      buildConnectorHttpsAgent({ ca_bundle: missing }, 'infoblox');
    } catch (e) {
      message = (e as Error).message;
    }

    expect(message).not.toBe('');
    expect(message).not.toContain('missing');
    expect(message).not.toContain('secret-location');
  });

  // A hostile org user can point ca_bundle at a device or FIFO; a synchronous readFileSync on
  // /dev/zero never returns and exhausts memory. Run in a child so a regression times out
  // instead of hanging the jest worker.
  it.each(['/dev/zero', '/dev/urandom'])('fails closed fast on a non-regular ca_bundle path (%s)', (device) => {
    expect(runIsolated(device)).toBe('threw');
  });

  it('fails closed on a FIFO ca_bundle path without blocking', () => {
    const fifo = path.join(dir, 'ca.fifo');
    execFileSync('mkfifo', [fifo]);
    expect(() => buildConnectorHttpsAgent({ ca_bundle: fifo }, 'veeam')).toThrow(/ca_bundle/);
  });

  it('fails closed on an oversized ca_bundle file', () => {
    const big = path.join(dir, 'big.pem');
    fs.writeFileSync(
      big,
      `${serverCert.certPem}\n${'#'.repeat(2 * 1024 * 1024)}\n`
    );
    expect(() => buildConnectorHttpsAgent({ ca_bundle: big }, 'veeam')).toThrow(/ca_bundle/);
  });

  it('rejects a directory as ca_bundle', () => {
    expect(() => buildConnectorHttpsAgent({ ca_bundle: dir }, 'veeam')).toThrow(/ca_bundle/);
  });

  it('fails closed on a ca_bundle file that holds no certificate', () => {
    const empty = path.join(dir, 'empty.pem');
    fs.writeFileSync(empty, 'not a certificate\n');

    expect(() => buildConnectorHttpsAgent({ ca_bundle: empty }, 'veeam')).toThrow(
      'veeam: ca_bundle contains no PEM certificate'
    );
  });

  it('rejects a non-string ca_bundle', () => {
    expect(() => buildConnectorHttpsAgent({ ca_bundle: 42 }, 'rubrik')).toThrow(/ca_bundle must be/);
  });
});
