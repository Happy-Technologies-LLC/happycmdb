// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * SCCM sends its SQL login only to a server it has authenticated. The real connector, the real `mssql`
 * and `tedious` libraries and a real TLS handshake run against a stand-in SQL Server on loopback; DNS
 * answers a public address, and the socket for it is pointed at the stand-in.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import net from 'net';
import * as os from 'os';
import * as path from 'path';
import { Duplex } from 'stream';
import tls from 'tls';

import { openConnection, sealConnection } from '@cmdb/common';

import SccmConnector from '../../../connectors/sccm/src/index';
import * as sccmMetadata from '../../../connectors/sccm/connector.json';

const PUBLIC = '93.184.216.34';
jest.mock('dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }));

/** The connection code below the availability switch. */
class EnabledSccmConnector extends SccmConnector {
  protected override requireAvailable(): void {}
}

const PRELOGIN = 0x12;
const LOGIN7 = 0x10;
const RESPONSE = 0x04;
const ENCRYPT = { OFF: 0x00, ON: 0x01, NOT_SUP: 0x02 };

function packet(type: number, payload: Buffer): Buffer {
  const header = Buffer.from([type, 0x01, 0, 0, 0, 0, 1, 0]);
  header.writeUInt16BE(header.length + payload.length, 2);
  return Buffer.concat([header, payload]);
}

/** VERSION and ENCRYPTION options, the terminator, then their data. */
const preloginAnswer = (encryption: number): Buffer => packet(RESPONSE, Buffer.from([
  0x00, 0, 11, 0, 6,
  0x01, 0, 17, 0, 1,
  0xff,
  16, 0, 0, 0, 0, 0,
  encryption,
]));

const DONE = Buffer.from([0xfd, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
/** Interface SQL_TSQL, TDS 7.4, a one-character program name and its version. */
const LOGINACK = Buffer.from([0xad, 12, 0, 1, 0x74, 0x00, 0x00, 0x04, 1, 0x73, 0x00, 16, 0, 0, 0]);

/** Calls `handle` for each complete TDS packet and returns the bytes left over. */
function packets(data: Buffer, handle: (type: number, payload: Buffer) => void): Buffer {
  let rest: Buffer = data;
  while (rest.length >= 8 && !(rest[0]! >= 0x14 && rest[0]! <= 0x17) && rest.length >= rest.readUInt16BE(2)) {
    const length = rest.readUInt16BE(2);
    handle(rest[0]!, rest.subarray(8, length));
    rest = rest.subarray(length);
  }
  return rest;
}

interface SqlServer {
  port: number;
  /** How each login packet arrived; it holds the SQL user name and password. */
  logins: Array<'cleartext' | 'tls'>;
  /** Resolves when the client's connection has closed, so nothing more can arrive. */
  closed: Promise<void>;
  close(): Promise<void>;
}
const open: SqlServer[] = [];

/** A SQL Server as far as a login: PRELOGIN, TLS wrapped in PRELOGIN packets, then LOGIN7. */
async function sqlServer(cert: { key: string; cert: string }, encryption = ENCRYPT.ON): Promise<SqlServer> {
  const secureContext = tls.createSecureContext(cert);
  const sockets: net.Socket[] = [];
  const { promise: closed, resolve: onClosed } = Promise.withResolvers<void>();
  const stand: SqlServer = {
    port: 0,
    logins: [],
    closed,
    close: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
      return promise;
    },
  };

  const server = net.createServer(socket => {
    sockets.push(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => onClosed());

    let handshaking = true;
    const outbox: Buffer[] = [];
    const wire = new Duplex({
      read: () => undefined,
      write: (chunk: Buffer, _encoding, done) => {
        if (!handshaking) {
          socket.write(chunk);
        } else if (outbox.push(chunk) === 1) {
          // One TDS message per TLS flight: the client reads exactly one per round.
          setImmediate(() => socket.write(packet(PRELOGIN, Buffer.concat(outbox.splice(0)))));
        }
        done();
      },
    });

    const startTls = () => {
      const secure = new tls.TLSSocket(wire, { isServer: true, secureContext });
      let plain: Buffer = Buffer.alloc(0);
      secure.on('error', () => socket.destroy());
      secure.on('data', (chunk: Buffer) => {
        plain = packets(Buffer.concat([plain, chunk]), type => {
          if (type === LOGIN7) stand.logins.push('tls');
          secure.write(packet(RESPONSE, type === LOGIN7 ? Buffer.concat([LOGINACK, DONE]) : DONE));
        });
      });
    };

    let buffered: Buffer = Buffer.alloc(0);
    let answered = false;
    socket.on('data', chunk => {
      buffered = packets(Buffer.concat([buffered, chunk]), (type, payload) => {
        if (type === LOGIN7) stand.logins.push('cleartext');
        if (!answered) {
          answered = true;
          socket.write(preloginAnswer(encryption));
          startTls();
        } else if (type === PRELOGIN) {
          wire.push(payload);
        }
      });
      // A bare TLS record: the handshake is over and the stream is no longer wrapped.
      if (buffered.length > 0 && buffered[0]! >= 0x14 && buffered[0]! <= 0x17) {
        handshaking = false;
        wire.push(buffered);
        buffered = Buffer.alloc(0);
      }
    });
  });

  const { promise: listening, resolve: onListening } = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', onListening);
  await listening;
  stand.port = (server.address() as net.AddressInfo).port;
  open.push(stand);
  return stand;
}

let dir: string;
function selfSigned(name: string, subjectAltName: string): { key: string; cert: string } {
  const key = path.join(dir, `${name}.key`);
  const cert = path.join(dir, `${name}.pem`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', key,
    '-out', cert, '-subj', `/CN=${name}`, '-addext', `subjectAltName=${subjectAltName}`], { stdio: 'ignore' });
  return { key: fs.readFileSync(key, 'utf8'), cert: fs.readFileSync(cert, 'utf8') };
}

let named: { key: string; cert: string };
let otherName: { key: string; cert: string };
let addressed: { key: string; cert: string };
let otherAddress: { key: string; cert: string };
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmdb-sccm-tls-'));
  named = selfSigned('named', 'DNS:sccm.example');
  otherName = selfSigned('other-name', 'DNS:other.example');
  addressed = selfSigned('addressed', `IP:${PUBLIC}`);
  otherAddress = selfSigned('other-address', 'IP:93.184.216.35');
}, 30000);
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(open.splice(0).map(server => server.close()));
});

const realConnect = net.connect;

/** Points the socket for the public address at the stand-in, then initializes the connector. */
async function connect(server: SqlServer, extra: Record<string, unknown> = {}, host = 'sccm.example') {
  jest.spyOn(net, 'connect').mockImplementation((() => realConnect({ host: '127.0.0.1', port: server.port })) as never);
  const connector = new EnabledSccmConnector({
    name: 'test', type: 'sccm', enabled: true,
    connection: {
      server: host, database: 'CM_TEST', site_code: 'T01', username: 'test-user', password: 'test-password-1',
      ...extra,
    },
  });
  try {
    await connector.initialize();
  } finally {
    await connector.cleanup();
  }
}

async function refused(server: SqlServer, reason: RegExp, extra?: Record<string, unknown>, host?: string) {
  await expect(connect(server, extra, host)).rejects.toThrow(reason);
  await server.closed;
  expect(server.logins).toEqual([]);
}

async function connects(server: SqlServer, extra: Record<string, unknown>, host?: string) {
  await expect(connect(server, extra, host)).resolves.toBeUndefined();
  expect(server.logins).toEqual(['tls']);
}

it('sends no login to a server with a self-signed certificate', async () => {
  await refused(await sqlServer(named), /self[- ]signed certificate/);
});

it('sends no login when a trusted certificate names another host', async () => {
  await refused(await sqlServer(otherName), /does not match certificate's altnames/, { ca_bundle: otherName.cert });
});

it('logs in to the same server when ca_bundle names its CA', async () => {
  await connects(await sqlServer(named), { ca_bundle: named.cert });
});

it('logs in without verification only when verify_ssl is false', async () => {
  await connects(await sqlServer(otherName), { verify_ssl: false });
});

it.each([
  ['does not support encryption', ENCRYPT.NOT_SUP],
  ['would encrypt the login only', ENCRYPT.OFF],
])('sends no login, even unverified, to a server that answers it %s', async (_label, encryption) => {
  for (const extra of [{}, { verify_ssl: false }]) {
    await refused(await sqlServer(named, encryption), /did not agree to encrypt/, extra);
  }
});

it('verifies a literal public address against the IP SAN of the certificate', async () => {
  await refused(await sqlServer(otherAddress), /does not match certificate's altnames/,
    { ca_bundle: otherAddress.cert }, PUBLIC);
  await connects(await sqlServer(addressed), { ca_bundle: addressed.cert }, PUBLIC);
});

it('declares verify_ssl and ca_bundle, so the secrets split keeps both readable and returns them', () => {
  const connection = { server: 'sccm.example', password: 'test-password-1', verify_ssl: false, ca_bundle: named.cert };
  const service = {
    encryptCredential: (value: unknown) => JSON.stringify(value),
    decryptCredential: (value: string) => JSON.parse(value),
  } as never;

  const sealed = sealConnection(connection, sccmMetadata.configuration_schema, service);
  expect(sealed.connection).toEqual({ server: 'sccm.example', verify_ssl: false, ca_bundle: named.cert });
  expect(openConnection(sealed.connection, sealed.secrets, service)).toEqual(connection);
});
