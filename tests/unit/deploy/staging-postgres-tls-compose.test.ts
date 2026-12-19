/**
 * HAP-1643: Build01 staging PostgreSQL TLS is switched by deploy environment alone.
 *
 * The compose file is interpolated the way Compose does (`${NAME:-default}`, `${NAME:?message}`) for two deploy
 * environments, and the api-server/migrator environment is fed to the real PostgresClient:
 *  - nothing set (TLS off, POSTGRES_TLS_DIR unset): the clients must construct without a TLS error, and the cert
 *    mount must still resolve to a directory that exists in a clean checkout (a missing bind source is created by the
 *    daemon inside the checkout, which the deployer refuses as dirty);
 *  - TLS on: the clients must verify the server against the mounted CA, and app-login (libpq) must follow the same mode.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { parse } from 'yaml';

import { PostgresClient } from '../../../packages/database/src/postgres/client';

jest.mock('@cmdb/common', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const COMPOSE_FILE = resolve(__dirname, '../../../deploy/build01-staging.compose.yml');
const COMPOSE_DIR = dirname(COMPOSE_FILE);

// Fake values only; the compose requires them to be set.
const REQUIRED = {
  POSTGRES_PASSWORD: 'test-password-1',
  POSTGRES_APP_PASSWORD: 'test-app-password-1',
  NEO4J_PASSWORD: 'test-password-1',
  JWT_SECRET: 'test-jwt-secret',
  JWT_ISSUER: 'test-issuer',
  JWT_AUDIENCE: 'test-audience',
  ENCRYPTION_KEY: 'test-encryption-key',
  AUDIT_CHAIN_KEY: 'test-audit-chain-key',
  STAGING_PUBLIC_URL: 'https://staging.invalid',
};

// `$$` is a literal `$`; `${NAME}`, `${NAME:-default}` and `${NAME:?message}` as Compose does (unset or empty uses the default).
function interpolate(value: string, env: Record<string, string>): string {
  return value.replace(/\$\$|\$\{(\w+)(?::([-?])([^}]*))?\}/g, (match, name?: string, op?: string, rest?: string) => {
    if (match === '$$') return '$';
    const set = env[name!];
    if (set !== undefined && set !== '') return set;
    if (op === '-') return rest!;
    if (op === '?') throw new Error(`${name} is required: ${rest}`);
    return '';
  });
}

type Service = { environment?: Record<string, unknown>; volumes?: string[]; command?: string[] };

function render(env: Record<string, string>): Record<string, Service> {
  const full = { ...REQUIRED, ...env };
  const doc = parse(readFileSync(COMPOSE_FILE, 'utf8')) as { services: Record<string, Service> };
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return interpolate(node, full);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]));
    return node;
  };
  return walk(doc.services) as Record<string, Service>;
}

// HAP-3751: postgres mounts the whole cert dir (it needs server.key); the clients mount only its ca/ subdirectory.
const CLIENT_SERVICES = ['api-server', 'app-login', 'app-login-password', 'migrator'];
const TLS_SERVICES = ['postgres', ...CLIENT_SERVICES];
// The host source of the single `:/tls:ro` mount, as Compose would resolve it (a relative source is against the compose file's directory).
const certMount = (svc: Service): string => {
  const mounts = (svc.volumes ?? []).filter((v) => v.endsWith(':/tls:ro'));
  expect(mounts).toHaveLength(1);
  const source = mounts[0].slice(0, -':/tls:ro'.length);
  expect(typeof source).toBe('string');
  expect(source).not.toBe('');
  return source;
};
const flag = (cmd: string[], key: string): string | undefined =>
  cmd.find((arg) => arg.startsWith(`${key}=`))?.slice(key.length + 1);

const POOL_VARS = ['NODE_ENV', 'POSTGRES_SSL_MODE', 'POSTGRES_SSL_ENABLED', 'POSTGRES_SSL_CA_FILE'] as const;
const saved = Object.fromEntries(POOL_VARS.map((name) => [name, process.env[name]]));
afterAll(() => POOL_VARS.forEach((name) => (saved[name] === undefined ? delete process.env[name] : (process.env[name] = saved[name]))));

// Construct the API's pool from a rendered service environment, as the container would start it.
function poolSsl(env: Record<string, unknown>): unknown {
  POOL_VARS.forEach((name) => delete process.env[name]);
  process.env['NODE_ENV'] = 'production';
  for (const name of POOL_VARS) if (name in env) process.env[name] = String(env[name]);
  const client = new PostgresClient({ _host: 'postgres', _port: 5432, _database: 'cmdb', _user: 'u', _password: 'p' });
  void client.pool.end();
  return client.pool.options.ssl;
}

describe('staging compose, TLS off (nothing set, POSTGRES_TLS_DIR unset)', () => {
  const services = render({});

  it.each(TLS_SERVICES)('mounts a non-empty cert source for %s that exists in a clean checkout', (name) => {
    const source = certMount(services[name]);
    const resolved = resolve(COMPOSE_DIR, source);
    expect(resolved).not.toBe(COMPOSE_DIR); // an empty source resolves to deploy/ itself
    expect(statSync(resolved).isDirectory()).toBe(true);
  });

  it('mounts the tracked postgres-tls-off in postgres and only its ca/ in the clients', () => {
    expect(resolve(COMPOSE_DIR, certMount(services['postgres']))).toBe(join(COMPOSE_DIR, 'postgres-tls-off'));
    for (const name of CLIENT_SERVICES) {
      expect(resolve(COMPOSE_DIR, certMount(services[name]))).toBe(join(COMPOSE_DIR, 'postgres-tls-off', 'ca'));
    }
  });

  it('starts postgres without TLS', () => {
    expect(flag(services['postgres'].command!, 'ssl')).toBe('off');
  });

  it.each(['api-server', 'migrator'])('lets the %s client start in cleartext, without a CA', (name) => {
    expect(poolSsl(services[name].environment!)).toBe(false);
  });

  it('keeps app-login in libpq disable mode', () => {
    expect(services['app-login'].environment!['PGSSLMODE']).toBe('disable');
  });
});

describe('staging compose, TLS on', () => {
  let dir: string;
  let caFile: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'hap1643-'));
    mkdirSync(join(dir, 'ca'));
    writeFileSync(join(dir, 'server.key'), 'test-server-key');
    writeFileSync(join(dir, 'server.crt'), 'test-server-cert');
    caFile = join(dir, 'ca', 'ca.crt');
    writeFileSync(caFile, 'test-ca-pem');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const on = (tlsDir: string) => ({ POSTGRES_SSL: 'on', POSTGRES_SSL_MODE: 'verify-full', POSTGRES_SSL_CA_FILE: '/tls/ca.crt', POSTGRES_TLS_DIR: tlsDir });
  const services = render(on('/srv/test-pg-tls'));

  it('mounts the deploy-supplied cert dir in postgres, only its ca/ in the clients, and serves with TLS from it', () => {
    expect(certMount(services['postgres'])).toBe('/srv/test-pg-tls');
    for (const name of CLIENT_SERVICES) expect(certMount(services[name])).toBe('/srv/test-pg-tls/ca');
    const cmd = services['postgres'].command!;
    expect(flag(cmd, 'ssl')).toBe('on');
    expect(flag(cmd, 'ssl_cert_file')).toBe('/tls/server.crt');
    expect(flag(cmd, 'ssl_key_file')).toBe('/tls/server.key');
    expect(flag(cmd, 'ssl_ca_file')).toBe('/tls/ca/ca.crt');
  });

  it.each(CLIENT_SERVICES)('gives %s a mount that holds only the CA, never server.key', (name) => {
    const real = render(on(dir))[name];
    const source = certMount(real);
    expect(source).toBe(join(dir, 'ca'));
    expect(readdirSync(source)).toEqual(['ca.crt']);
    expect(existsSync(join(source, 'server.key'))).toBe(false);
    // no other bind mount of the client is a directory holding the key either
    for (const volume of real.volumes!) {
      const hostPath = resolve(COMPOSE_DIR, volume.split(':')[0]);
      if (existsSync(hostPath) && statSync(hostPath).isDirectory()) expect(existsSync(join(hostPath, 'server.key'))).toBe(false);
    }
  });

  it('gives postgres the whole cert dir, which holds server.key', () => {
    const source = certMount(render(on(dir))['postgres']);
    expect(source).toBe(dir);
    expect(readdirSync(source)).toEqual(expect.arrayContaining(['server.key', 'server.crt', 'ca']));
  });

  it.each(['api-server', 'migrator'])('makes the %s client verify the server against the mounted CA', (name) => {
    const env = { ...services[name].environment!, POSTGRES_SSL_CA_FILE: caFile }; // the container path, remapped to the fixture's ca/ca.crt
    expect(services[name].environment!['POSTGRES_SSL_CA_FILE']).toBe('/tls/ca.crt');
    expect(poolSsl(env)).toMatchObject({ rejectUnauthorized: true, ca: 'test-ca-pem' });
  });

  it('keeps the in-container CA path /tls/ca.crt for every client, libpq included', () => {
    for (const name of ['migrator', 'app-login-password']) expect(services[name].environment!['POSTGRES_SSL_CA_FILE']).toBe('/tls/ca.crt');
    expect(services['app-login'].environment!['PGSSLROOTCERT']).toBe('/tls/ca.crt');
  });

  it('follows the mode in api-server POSTGRES_SSL_ENABLED and in app-login libpq settings', () => {
    expect(services['api-server'].environment!['POSTGRES_SSL_ENABLED']).toBe('verify-full');
    expect(services['app-login'].environment!['PGSSLMODE']).toBe('verify-full');
  });
});
