/**
 * HAP-1379 / HAP-1647: the Neo4j healthcheck (Compose) and liveness probe (k8s) must not carry
 * the password in argv or print it, must not start a JVM (cypher-shell timed out on a busy host),
 * and must end by themselves inside their configured timeout.
 *
 * Compose interpolates `${VAR}` at config time, so a password in the test array is
 * stored in `docker inspect` (Config.Healthcheck.Test), anything the probe hands a child
 * process is in that process's /proc/<pid>/cmdline (`ps`, `docker top`), and anything it
 * prints is kept in State.Health.Log. The probe takes the password from the container's own
 * NEO4J_AUTH when it runs and sends it as an HTTP Basic header written by a bash builtin.
 *
 * Each probe is run as Docker would (exec argv) against a fake Neo4j on loopback; only the two
 * port numbers are rewritten. PATH holds only the programs the probe needs. A case runs once as
 * it is, for the exit status and output, and once under `set -x` (from BASH_ENV), which records
 * every command the shell runs, expanded, including one named by absolute path.
 */
import { execFileSync, spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { once } from 'events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { createServer as createHttpServer, Server as HttpServer } from 'http';
import { AddressInfo, connect, createServer as createTcpServer, Server, Socket } from 'net';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { setTimeout as sleep } from 'timers/promises';
import { parse, parseAllDocuments } from 'yaml';

const REPO = resolve(__dirname, '../../..');
// Per run, so no fixed credential-shaped literal lives in the repo, and long enough that base64 wraps its output.
const RANDOM = randomBytes(40).toString('hex');
// Every character class the probe could mangle.
const PASSWORD = `a/b:c$d "e' f\\g%s ${RANDOM}`;
// What must never be printed: the password (by its random tail, which no quoting alters) and the Basic credential.
const SECRETS = [RANDOM, Buffer.from(`neo4j:${PASSWORD}`).toString('base64').slice(0, 24)];
const BUILTINS = new Set(execFileSync('bash', ['-c', 'compgen -b; compgen -k'], { encoding: 'utf8' }).split('\n'));
const OK_REPLY = '{"results":[{"columns":["1"],"data":[{"row":[1],"meta":[null]}]}],"errors":[]}';

interface Probe {
  argv: string[];
  timeoutSeconds: number;
}

interface Ports {
  bolt: number;
  http: number;
}

function composeProbe(file: string, service: string): Probe {
  const { environment, healthcheck } = parse(readFileSync(resolve(REPO, file), 'utf8')).services[service];
  const env: string[] = Array.isArray(environment)
    ? environment
    : Object.entries(environment ?? {}).map(([name, value]) => `${name}=${value}`);
  if (!env.some((entry) => entry.startsWith('NEO4J_AUTH=neo4j/'))) {
    throw new Error(`${file}: ${service} does not declare NEO4J_AUTH=neo4j/<password>`);
  }
  const [kind, ...argv]: string[] = healthcheck.test;
  if (kind !== 'CMD') throw new Error(`${file}: ${service} healthcheck is not CMD`);
  return {
    // Compose interpolation of what these probes use: `$$` escapes a literal `$`.
    argv: argv.map((arg) =>
      arg.replace(/\$\$|\$\{?\w/g, (m) => {
        if (m === '$$') return '$';
        throw new Error(`${file}: unmodelled interpolation near ${m}`);
      })
    ),
    timeoutSeconds: Number(/^(\d+)s$/.exec(healthcheck.timeout)?.[1]),
  };
}

function livenessProbe(file: string): Probe {
  const statefulSet = parseAllDocuments(readFileSync(resolve(REPO, file), 'utf8'))
    .map((doc) => doc.toJS())
    .find((doc) => doc.kind === 'StatefulSet');
  const neo4j = statefulSet.spec.template.spec.containers.find((c: { name: string }) => c.name === 'neo4j');
  expect(neo4j.env.map((e: { name: string }) => e.name)).toContain('NEO4J_AUTH');
  return { argv: neo4j.livenessProbe.exec.command, timeoutSeconds: neo4j.livenessProbe.timeoutSeconds };
}

const PROBES: [string, () => Probe][] = [
  ...[
    ['deploy/build01-staging.compose.yml', 'neo4j'],
    ['infrastructure/docker/docker-compose.yml', 'neo4j'],
    ['infrastructure/docker/docker-compose.test.yml', 'neo4j'],
    ['tests/e2e/docker-compose.e2e.yml', 'neo4j-e2e'],
  ].map(([file, service]): [string, () => Probe] => [file, () => composeProbe(file, service)]),
  [
    'infrastructure/kubernetes/statefulsets/neo4j-statefulset.yaml',
    () => livenessProbe('infrastructure/kubernetes/statefulsets/neo4j-statefulset.yaml'),
  ],
];

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'hap1379-'));
  const onPath = (name: string) =>
    process.env.PATH!.split(':')
      .map((entry) => join(entry, name))
      .find((candidate) => existsSync(candidate));
  // Everything the probe may start. `g` prefix: GNU coreutils on macOS.
  for (const name of ['bash', 'timeout', 'base64']) symlinkSync((onPath(name) ?? onPath(`g${name}`))!, join(dir, name));
  writeFileSync(join(dir, 'xtrace.sh'), 'exec 9>>"$TRACE"\nBASH_XTRACEFD=9\nset -x\n');
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Runs the probe once, as Docker would. A probe that outlives 15 s is stopped with SIGTERM; its own bound uses SIGKILL. */
async function exec(argv: string[], ports: Ports, password: string, extraEnv: Record<string, string> = {}) {
  const [command, ...args] = argv.map((arg) =>
    arg.replace('/127.0.0.1/7687', `/127.0.0.1/${ports.bolt}`).replace('/127.0.0.1/7474', `/127.0.0.1/${ports.http}`)
  );
  const child = spawn(command, args, {
    env: { PATH: dir, NEO4J_AUTH: `neo4j/${password}`, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15_000,
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (output += chunk));
  const [code, signal] = await once(child, 'close');
  for (const secret of SECRETS) expect(output).not.toContain(secret);
  return { code: code as number | null, signal: signal as NodeJS.Signals | null };
}

const isProgramPath = (word: string) => word.startsWith('/') && existsSync(word) && statSync(word).isFile();

/** The commands in an xtrace that start a program: a first word that is no builtin, or any word naming a program by path. */
const programs = (trace: string) =>
  trace.split('\n').flatMap((line) => {
    const command = /^\++ (.*)/.exec(line)?.[1];
    if (!command) return [];
    const words = command.split(' ');
    const external = !/^\w+=/.test(words[0]) && !BUILTINS.has(words[0]);
    return external || words.some(isProgramPath) ? [command] : [];
  });

/** A fake Neo4j: a Bolt port that accepts, and the transaction endpoint answering `reply` (null: never answers). */
function useFakeNeo4j() {
  const fake = { reply: OK_REPLY as string | null, ports: { bolt: 0, http: 0 } };
  const bolt = () => createTcpServer((socket) => socket.on('error', () => {}).end());
  // Answers as Neo4j does: 401 on bad credentials, 200 with `errors` on a failed query.
  const http = () =>
    createHttpServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        if (fake.reply === null) return;
        const basic = `Basic ${Buffer.from(`neo4j:${PASSWORD}`).toString('base64')}`;
        if (req.headers.authorization !== basic) {
          res.writeHead(401).end('{"errors":[{"code":"Neo.ClientError.Security.Unauthorized"}]}');
          return;
        }
        const asked = req.url === '/db/neo4j/tx/commit' && JSON.parse(body).statements[0].statement === 'RETURN 1';
        res.writeHead(asked ? 200 : 404).end(asked ? fake.reply : '');
      });
    });
  let servers: [Server, HttpServer];
  beforeEach(async () => {
    fake.reply = OK_REPLY;
    servers = [bolt(), http()];
    await Promise.all(servers.map((server) => once(server.listen(0, '127.0.0.1'), 'listening')));
    const [boltPort, httpPort] = servers.map((server) => (server.address() as AddressInfo).port);
    fake.ports = { bolt: boltPort, http: httpPort };
  });
  afterEach(async () => {
    servers[1].closeAllConnections();
    // A test may have closed one already; close() still emits 'close' then.
    await Promise.all(servers.map((server) => once(server.close(), 'close')));
  });
  return { fake, close: (which: keyof Ports) => once(servers[which === 'bolt' ? 0 : 1].close(), 'close') };
}

/** A port whose accept queue is full, so a further connect stays pending: the listener never accepts. */
async function fullAcceptQueue() {
  const listener = spawn(
    process.execPath,
    [
      '-e',
      `const s = require('net').createServer();
       s.listen(0, '127.0.0.1', 1, () => {
         require('fs').writeSync(1, String(s.address().port));
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
       });`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );
  const port = Number((await once(listener.stdout!, 'data'))[0]);
  const sockets: Socket[] = [];
  let pending = false;
  while (!pending && sockets.length < 16) {
    const socket = connect(port, '127.0.0.1');
    sockets.push(socket);
    pending = await Promise.race([once(socket, 'connect').then(() => false), sleep(500, true)]);
  }
  expect(pending).toBe(true);
  return {
    port,
    close: () => {
      sockets.forEach((socket) => socket.destroy());
      listener.kill('SIGKILL');
    },
  };
}

describe('Neo4j probes', () => {
  it('use one command everywhere, apart from the bound', () => {
    const commands = PROBES.map(([, probe]) => probe().argv.filter((_, i) => i !== 3));
    expect(commands).toEqual(commands.map(() => commands[0]));
  });

  describe.each(PROBES)('%s', (_file, probe) => {
    const { fake, close } = useFakeNeo4j();

    const run = async (password = PASSWORD) => {
      const { argv } = probe();
      const { code } = await exec(argv, fake.ports, password);
      const trace = join(dir, 'trace');
      writeFileSync(trace, '');
      await exec(argv, fake.ports, password, { BASH_ENV: join(dir, 'xtrace.sh'), TRACE: trace });
      return { code, started: programs(readFileSync(trace, 'utf8')) };
    };

    it('bounds the whole command below the configured timeout', () => {
      const { argv, timeoutSeconds } = probe();
      expect(argv.slice(0, 3)).toEqual(['timeout', '-s', 'KILL']);
      expect(Number(argv[3])).toBeGreaterThan(0);
      expect(Number(argv[3])).toBeLessThan(timeoutSeconds);
    });

    it('passes with the password from NEO4J_AUTH, starting only base64, without arguments', async () => {
      expect(await run()).toEqual({ code: 0, started: ['base64'] });
    });

    it('fails with a wrong password', async () => {
      expect(await run(`${PASSWORD}x`)).toEqual({ code: 1, started: ['base64'] });
    });

    it.each([
      ['an error and no row', '{"results":[],"errors":[{"code":"Neo.ClientError.Database.DatabaseNotFound"}]}'],
      ['a row and an error', OK_REPLY.replace('"errors":[]', '"errors":[{"code":"Neo.TransientError.General"}]')],
      ['neither row nor error', '{"results":[],"errors":[]}'],
    ])('fails on a reply with %s', async (_name, reply) => {
      fake.reply = reply;
      expect(await run()).toEqual({ code: 1, started: ['base64'] });
    });

    it.each(['bolt', 'http'] as const)('fails when the %s port is closed', async (which) => {
      await close(which);
      expect((await run()).code).toBe(1);
    });
  });

  describe('end by themselves', () => {
    const { fake } = useFakeNeo4j();
    // All five at once: each takes as long as its own bound.
    // 'bound' means the probe's own `timeout` ended it: GNU timeout dies of the SIGKILL (137 to a shell), uutils exits 124.
    const endings = async (ports: Ports) =>
      (await Promise.all(PROBES.map(([, probe]) => exec(probe().argv, ports, PASSWORD)))).map(({ code, signal }) =>
        signal === 'SIGKILL' || code === 137 || code === 124 ? 'bound' : (signal ?? code)
      );
    const bounded = PROBES.map(() => 'bound');

    it('when the server never answers', async () => {
      fake.reply = null;
      expect(await endings(fake.ports)).toEqual(bounded);
    }, 30_000);

    // Linux leaves a connect to a full queue pending; macOS resets it.
    (process.platform === 'linux' ? it : it.skip).each(['bolt', 'http'] as const)(
      'when the %s accept queue is full',
      async (which) => {
        const queue = await fullAcceptQueue();
        try {
          expect(await endings({ ...fake.ports, [which]: queue.port })).toEqual(bounded);
        } finally {
          queue.close();
        }
      },
      30_000
    );
  });
});
