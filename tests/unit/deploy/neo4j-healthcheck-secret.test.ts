/**
 * HAP-1379 / HAP-1647: the Neo4j healthcheck (Compose) and liveness probe (k8s) must not carry
 * the password in argv, and must not start a JVM (cypher-shell timed out on a busy host).
 *
 * Compose interpolates `${VAR}` at config time, so a password in the test array is
 * stored in `docker inspect` (Config.Healthcheck.Test), and anything it hands a child
 * process is in that process's /proc/<pid>/cmdline (`ps`, `docker top`). The probe takes
 * the password from the container's own NEO4J_AUTH when it runs and sends it as an HTTP
 * Basic header written by a bash builtin, after checking that Bolt listens.
 *
 * Each probe is run as Docker would (exec argv) against a fake Neo4j on loopback; only the
 * two port numbers are rewritten (and, against a hung server, the read timeout). `base64`,
 * the only program it starts, is wrapped to record its argv.
 */
import { spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { once } from 'events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createServer as createHttpServer } from 'http';
import { AddressInfo, createServer as createTcpServer, Server } from 'net';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { parse, parseAllDocuments } from 'yaml';

const REPO = resolve(__dirname, '../../..');
// Every character class the probe could mangle, plus a per-run part so no fixed credential-shaped literal lives in the
// repo. Long enough that base64 wraps its output.
const PASSWORD = `a/b:c$d "e' f\\g%s ${randomBytes(40).toString('hex')}`;

function composeProbe(file: string, service: string): string[] {
  const [kind, ...argv]: string[] = parse(readFileSync(resolve(REPO, file), 'utf8')).services[service].healthcheck.test;
  if (kind !== 'CMD') throw new Error(`${file}: ${service} healthcheck is not CMD`);
  // Compose interpolation of what these probes use: `$$` escapes a literal `$`.
  return argv.map((arg) =>
    arg.replace(/\$\$|\$\{?\w/g, (m) => {
      if (m === '$$') return '$';
      throw new Error(`${file}: unmodelled interpolation near ${m}`);
    })
  );
}

function livenessProbe(file: string): string[] {
  const statefulSet = parseAllDocuments(readFileSync(resolve(REPO, file), 'utf8'))
    .map((doc) => doc.toJS())
    .find((doc) => doc.kind === 'StatefulSet');
  const neo4j = statefulSet.spec.template.spec.containers.find((c: { name: string }) => c.name === 'neo4j');
  expect(neo4j.env.map((e: { name: string }) => e.name)).toContain('NEO4J_AUTH');
  return neo4j.livenessProbe.exec.command;
}

const PROBES: [string, () => string[]][] = [
  ...[
    ['deploy/build01-staging.compose.yml', 'neo4j'],
    ['infrastructure/docker/docker-compose.yml', 'neo4j'],
    ['infrastructure/docker/docker-compose.test.yml', 'neo4j'],
    ['tests/e2e/docker-compose.e2e.yml', 'neo4j-e2e'],
  ].map(([file, service]): [string, () => string[]] => [file, () => composeProbe(file, service)]),
  [
    'infrastructure/kubernetes/statefulsets/neo4j-statefulset.yaml',
    () => livenessProbe('infrastructure/kubernetes/statefulsets/neo4j-statefulset.yaml'),
  ],
];

describe('Neo4j probes', () => {
  it('use one command everywhere', () => {
    const commands = PROBES.map(([, probe]) => probe());
    expect(commands).toEqual(commands.map(() => commands[0]));
  });

  describe.each(PROBES)('%s', (_file, probe) => {
    let dir: string;
    let bolt: Server;
    let http: Server;
    let queryError: boolean;
    let hung: boolean;
    let ports: { bolt: number; http: number };

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), 'hap1379-'));
      writeFileSync(join(dir, 'base64'), '#!/bin/sh\necho "$0 $*" >> "$ARGV_LOG"\nPATH=/usr/bin:/bin exec base64 "$@"\n');
      chmodSync(join(dir, 'base64'), 0o755);
      queryError = false;
      hung = false;
      bolt = createTcpServer((socket) => socket.on('error', () => {}).end());
      // Answers as Neo4j's transaction endpoint does: 401 on bad credentials, 200 with `errors` on a failed query.
      http = createHttpServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          if (hung) return;
          const basic = `Basic ${Buffer.from(`neo4j:${PASSWORD}`).toString('base64')}`;
          if (req.headers.authorization !== basic) {
            res.writeHead(401).end('{"errors":[{"code":"Neo.ClientError.Security.Unauthorized"}]}');
            return;
          }
          const ran = req.url === '/db/neo4j/tx/commit' && JSON.parse(body).statements[0].statement === 'RETURN 1';
          res.writeHead(200).end(
            ran && !queryError
              ? '{"results":[{"columns":["1"],"data":[{"row":[1],"meta":[null]}]}],"errors":[]}'
              : '{"results":[],"errors":[{"code":"Neo.ClientError.Database.DatabaseNotFound"}]}'
          );
        });
      });
      await Promise.all([once(bolt.listen(0, '127.0.0.1'), 'listening'), once(http.listen(0, '127.0.0.1'), 'listening')]);
      ports = { bolt: (bolt.address() as AddressInfo).port, http: (http.address() as AddressInfo).port };
    });

    afterEach(async () => {
      http.closeAllConnections();
      // A test may have closed one already; close() still emits 'close' then.
      await Promise.all([once(bolt.close(), 'close'), once(http.close(), 'close')]);
      rmSync(dir, { recursive: true, force: true });
    });

    const run = async (password: string): Promise<number | null> => {
      const [command, ...args] = probe().map((arg) =>
        arg
          .replace('/127.0.0.1/7687', `/127.0.0.1/${ports.bolt}`)
          .replace('/127.0.0.1/7474', `/127.0.0.1/${ports.http}`)
          .replace('read -r -t 4 ', hung ? 'read -r -t 1 ' : 'read -r -t 4 ')
      );
      const child = spawn(command, args, {
        env: { PATH: `${dir}:/usr/bin:/bin`, NEO4J_AUTH: `neo4j/${password}`, ARGV_LOG: join(dir, 'argv') },
        stdio: 'ignore',
        timeout: 10_000,
      });
      const [code] = await once(child, 'close');
      return code;
    };

    it('passes with the password from NEO4J_AUTH, which reaches no argv', async () => {
      expect(await run(PASSWORD)).toBe(0);
      const argv = readFileSync(join(dir, 'argv'), 'utf8');
      expect(argv).toContain('base64');
      for (const secret of [PASSWORD, Buffer.from(`neo4j:${PASSWORD}`).toString('base64').slice(0, 24)]) {
        expect(probe().join('\n')).not.toContain(secret);
        expect(argv).not.toContain(secret);
      }
    });

    it('fails with a wrong password', async () => {
      expect(await run(`${PASSWORD}x`)).not.toBe(0);
    });

    it('ends by itself when the server never answers', async () => {
      hung = true;
      expect(await run(PASSWORD)).toBe(1);
    });

    it('fails when the query returns an error', async () => {
      queryError = true;
      expect(await run(PASSWORD)).not.toBe(0);
    });

    it.each(['bolt', 'http'] as const)('fails when the %s port is closed', async (which) => {
      await once((which === 'bolt' ? bolt : http).close(), 'close');
      expect(await run(PASSWORD)).not.toBe(0);
    });
  });
});
