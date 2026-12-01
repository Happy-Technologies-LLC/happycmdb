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
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { readFileSync } from 'fs';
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

const TLS_SERVICES = ['postgres', 'api-server', 'migrator', 'app-login'];
const certMount = (svc: Service): string => {
  const mounts = (svc.volumes ?? []).filter((v) => v.endsWith(':/tls:ro'));
  expect(mounts).toHaveLength(1);
  return mounts[0].slice(0, -':/tls:ro'.length);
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

  it('mounts a cert directory that exists in a clean checkout, the same one everywhere', () => {
    const sources = TLS_SERVICES.map((name) => certMount(services[name]));
    expect(new Set(sources).size).toBe(1);
    expect(statSync(resolve(COMPOSE_DIR, sources[0])).isDirectory()).toBe(true);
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
    caFile = join(dir, 'ca.crt');
    writeFileSync(caFile, 'test-ca-pem');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const on = { POSTGRES_SSL: 'on', POSTGRES_SSL_MODE: 'verify-full', POSTGRES_SSL_CA_FILE: '/tls/ca.crt', POSTGRES_TLS_DIR: '/srv/test-pg-tls' };
  const services = render(on);

  it('mounts the deploy-supplied cert dir and serves with TLS from it', () => {
    for (const name of TLS_SERVICES) expect(certMount(services[name])).toBe('/srv/test-pg-tls');
    const cmd = services['postgres'].command!;
    expect(flag(cmd, 'ssl')).toBe('on');
    expect(flag(cmd, 'ssl_cert_file')).toMatch(/^\/tls\//);
    expect(flag(cmd, 'ssl_key_file')).toMatch(/^\/tls\//);
    expect(flag(cmd, 'ssl_ca_file')).toBe('/tls/ca.crt');
  });

  it.each(['api-server', 'migrator'])('makes the %s client verify the server against the mounted CA', (name) => {
    const env = { ...services[name].environment!, POSTGRES_SSL_CA_FILE: caFile }; // the container path, remapped to a fixture
    expect(services[name].environment!['POSTGRES_SSL_CA_FILE']).toBe('/tls/ca.crt');
    expect(poolSsl(env)).toMatchObject({ rejectUnauthorized: true, ca: 'test-ca-pem' });
  });

  it('follows the mode in api-server POSTGRES_SSL_ENABLED and in app-login libpq settings', () => {
    expect(services['api-server'].environment!['POSTGRES_SSL_ENABLED']).toBe('verify-full');
    expect(services['app-login'].environment!['PGSSLMODE']).toBe('verify-full');
    expect(services['app-login'].environment!['PGSSLROOTCERT']).toBe('/tls/ca.crt');
  });
});
