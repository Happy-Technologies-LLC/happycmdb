// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3281 (PQC phase C): the `--require` preload makes a stock Node client negotiate MLKEM1024.
 *
 * Each case starts a real TLS server in this process (the group list it accepts is the variable) and runs a
 * real child `node` client with or without `--require tls-preload`. The preload is the shipped TypeScript,
 * transpiled to a scratch dir. Certificates are throwaway and generated per run, never committed.
 */
import { execFile, execFileSync } from 'child_process';
import fs from 'fs';
import https from 'https';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import ts from 'typescript';

jest.setTimeout(60_000);

// Outcome of one client run: what the server's key exchange was, or why the handshake failed.
interface ClientResult {
  group?: string;
  status?: number;
  error?: string;
}

// One child script, three client stacks: raw tls, https (the path axios and most connectors take) and global fetch.
const CLIENT = `
const [mode, port, ca] = process.argv.slice(2);
const done = (r) => { console.log(JSON.stringify(r)); process.exit(0); };
const fail = (e) => done({ error: String((e && (e.code || e.message)) || e) });
if (mode === 'tls') {
  const s = require('tls').connect({ host: 'localhost', port: +port, ca, servername: 'localhost' }, () =>
    done({ group: s.getEphemeralKeyInfo().name }));
  s.on('error', fail);
} else if (mode === 'https') {
  const req = require('https').get({ host: 'localhost', port: +port, ca, path: '/' }, (res) =>
    done({ group: res.socket.getEphemeralKeyInfo().name }));
  req.on('error', fail);
} else {
  // fetch reads the CA from NODE_EXTRA_CA_CERTS and cannot expose the socket. The server only offers one group,
  // so a completed request is proof of that group.
  fetch('https://localhost:' + port + '/').then((r) => done({ status: r.status }), (e) => fail(e.cause || e));
}
`;

let dir: string;
let key: string;
let cert: string;
let preload: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tls-preload-test-'));
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost',
      '-keyout',
      keyFile,
      '-out',
      certFile,
    ],
    { stdio: 'ignore' }
  );
  key = fs.readFileSync(keyFile, 'utf8');
  cert = fs.readFileSync(certFile, 'utf8');
  const source = fs.readFileSync(path.join(__dirname, '..', 'tls-preload.ts'), 'utf8');
  preload = path.join(dir, 'tls-preload.js');
  fs.writeFileSync(
    preload,
    ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText
  );
  fs.writeFileSync(path.join(dir, 'client.js'), CLIENT);
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

async function withServer<T>(serverGroups: string, run: (port: number) => Promise<T>): Promise<T> {
  const server = https.createServer(
    { key, cert, ecdhCurve: serverGroups, minVersion: 'TLSv1.3' },
    (_req, res) => res.end('ok')
  );
  server.on('tlsClientError', () => undefined); // the refused handshakes are the point of some cases
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await run((server.address() as AddressInfo).port);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

function client(
  mode: 'tls' | 'https' | 'fetch',
  port: number,
  opts: { preload: boolean; groups?: string }
): Promise<ClientResult & { exitCode: number }> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'],
    NODE_EXTRA_CA_CERTS: path.join(dir, 'cert.pem'),
  };
  if (opts.groups !== undefined) env['TLS_GROUPS'] = opts.groups;
  const args = [
    ...(opts.preload ? ['--require', preload] : []),
    path.join(dir, 'client.js'),
    mode,
    String(port),
    cert,
  ];
  return new Promise((resolve) =>
    execFile(process.execPath, args, { env }, (err, stdout, stderr) => {
      const exitCode = err ? ((err as { code?: number }).code ?? 1) : 0;
      let parsed: ClientResult = { error: stderr.trim() };
      try {
        parsed = JSON.parse(stdout.trim().split('\n').pop() ?? '') as ClientResult;
      } catch {
        /* startup failure: no JSON line, stderr carries the reason */
      }
      resolve({ ...parsed, exitCode });
    })
  );
}

describe('tls-preload', () => {
  it.each(['tls', 'https'] as const)(
    '%s client negotiates MLKEM1024 with the preload',
    async (mode) => {
      const r = await withServer('MLKEM1024', (port) => client(mode, port, { preload: true }));
      expect(r.error).toBeUndefined();
      expect(r.group).toBe('MLKEM1024');
    }
  );

  it('fetch completes against a MLKEM1024-only server with the preload', async () => {
    const r = await withServer('MLKEM1024', (port) => client('fetch', port, { preload: true }));
    expect(r).toMatchObject({ status: 200, exitCode: 0 });
  });

  it.each(['tls', 'https', 'fetch'] as const)(
    '%s client fails a MLKEM1024-only server without the preload',
    async (mode) => {
      const r = await withServer('MLKEM1024', (port) => client(mode, port, { preload: false }));
      expect(r.group).toBeUndefined();
      expect(r.status).toBeUndefined();
      expect(r.error).toBeTruthy();
    }
  );

  it('keeps the classical fallback: a third-party X25519-only server still completes', async () => {
    const r = await withServer('X25519', (port) => client('tls', port, { preload: true }));
    expect(r).toMatchObject({ group: 'X25519', exitCode: 0 });
  });

  it('TLS_GROUPS replaces the default list', async () => {
    const r = await withServer('MLKEM1024', (port) =>
      client('tls', port, { preload: true, groups: 'X25519' })
    );
    expect(r.group).toBeUndefined();
    expect(r.error).toBeTruthy();
  });

  it('an empty TLS_GROUPS means unset, not an empty group list', async () => {
    const r = await withServer('MLKEM1024', (port) =>
      client('tls', port, { preload: true, groups: '' })
    );
    expect(r.group).toBe('MLKEM1024');
  });

  it('refuses to start on a group list the runtime cannot use', async () => {
    const r = await client('tls', 1, { preload: true, groups: 'not-a-group' });
    expect(r.exitCode).not.toBe(0);
    expect(r.group).toBeUndefined();
    expect(r.error).toContain('TLS_GROUPS');
  });
});
