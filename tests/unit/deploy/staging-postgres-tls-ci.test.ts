/**
 * HAP-3751: the hosted `staging-postgres-tls` job runs deploy/test-staging-postgres-tls.sh, which proves the staging Postgres TLS
 * switch with a throwaway CA. The real script runs here under stub docker/openssl/sudo (every call lands in "$OUT.calls"), so
 * what is asserted is its own sequencing, assertions and cleanup; whether Postgres really speaks TLS is the hosted job's proof.
 * The ci-rollup step is the real shell of .github/workflows/test.yml under a stub `gh`.
 */
import { spawn, spawnSync } from 'child_process';
import { once } from 'events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { parse } from 'yaml';

const REPO = resolve(__dirname, '../../..');
const SCRIPT = join(REPO, 'deploy/test-staging-postgres-tls.sh');
const WORKFLOW = join(REPO, '.github/workflows/test.yml');
const RUN = { GITHUB_RUN_ID: '4242', GITHUB_RUN_ATTEMPT: '3' };
const PROJECT = 'stg-tls-ci-4242-3';
const COMPOSE = `[${PROJECT}] docker compose -f deploy/build01-staging.compose.yml`;

// Knobs (env of the script run) steer the stub; the default is a fully healthy TLS stack.
const DOCKER_STUB = [
  'echo "[$COMPOSE_PROJECT_NAME] docker $(printf "%s" "$*" | tr "\\n" " ")" >> "$OUT.calls"',
  'echo "$POSTGRES_TLS_DIR" > "$OUT.tlsdir"',
  '[ "$1" = compose ] || exit 0',
  'shift',
  'for last; do :; done',
  'case "$*" in',
  '  *" exec "*pg_stat_ssl*)',
  '    if [ -n "$BLOCK_SSL" ]; then',
  '      echo "TLS BLOCKED" >&2',
  '      i=0; while [ "$i" -lt 100 ]; do sleep 0.2; i=$((i + 1)); done',
  '      exit 1',
  '    fi',
  '    case "$*" in',
  '      *PROOF_CA=*)',
  '        if [ -n "$WRONG_CA_OK" ]; then echo \'[{"ssl":true}]\'; exit 0; fi',
  '        echo "refused: ${WRONG_CODE:-SELF_SIGNED_CERT_IN_CHAIN}"; exit 1;;',
  '    esac',
  '    if [ -n "$FAIL_SSL" ]; then echo "refused: CERT_HAS_EXPIRED"; exit 1; fi',
  '    if [ -n "$SSL_FALSE" ]; then echo \'[{"ssl":false}]\'; exit 0; fi',
  '    echo \'[{"ssl":true}]\';;',
  '  *" exec "*psql*) echo "${SSL_SETTING:-on}";;',
  '  *" exec "*"id -u"*) echo "${API_UID:-1001}";;',
  '  *" exec "*"test -r"*) [ -z "$CA_UNREADABLE" ] || exit 1;;',
  '  *" exec "*"ls -A /tls"*) echo ca.crt; [ -z "$LEAK_KEY" ] || echo server.key;;',
  '  *" logs "*)',
  '    [ -z "$PG_LOG_ERROR" ] || echo "FATAL:  could not load server certificate file"',
  '    echo "LOG:  database system is ready to accept connections";;',
  '  *" run "*) [ "$last" != "$FAIL_ONESHOT" ] || exit 1;;',
  '  *"up -d --wait postgres"*)',
  '    { stat -c "%a %U %n" "$POSTGRES_TLS_DIR" "$POSTGRES_TLS_DIR/ca" "$POSTGRES_TLS_DIR/server.crt" "$POSTGRES_TLS_DIR/server.key" "$POSTGRES_TLS_DIR/ca/ca.crt"',
  '      echo "ca/: $(ls -A "$POSTGRES_TLS_DIR/ca" | tr "\\n" " ")"',
  '      echo "env: $POSTGRES_SSL $POSTGRES_SSL_MODE $POSTGRES_SSL_CA_FILE"',
  '    } > "$OUT.layout";;',
  'esac',
  'exit 0',
];
// openssl writes a placeholder to every -out/-keyout file, so the throwaway directory has real content to remove.
const OPENSSL_STUB = [
  'echo "openssl $*" >> "$OUT.calls"',
  // x509 -CAcreateserial without -CAserial drops <ca>.srl next to the CA certificate, which is the directory the clients mount.
  'case " $* " in *" -CAcreateserial "*) case " $* " in *" -CAserial "*) ;; *) ca=$(echo "$*" | sed -n "s/.* -CA \\([^ ]*\\) .*/\\1/p"); echo 1 > "${ca%.*}.srl";; esac;; esac',
  'while [ $# -gt 0 ]; do case "$1" in -out|-keyout) [ "$2" = /dev/null ] || echo "fake-$1" > "$2"; shift;; esac; shift; done',
  'exit 0',
];
// sudo -n: the chown to uid 70 cannot happen unprivileged here (recorded only); anything else runs. SUDO_FAIL = no sudo available.
const SUDO_STUB = [
  'echo "sudo $*" >> "$OUT.calls"',
  '[ -z "$SUDO_FAIL" ] || exit 1',
  'shift',
  '[ "$1" != chown ] || exit 0',
  'exec "$@"',
];

describe('HAP-3751: deploy/test-staging-postgres-tls.sh', () => {
  let dir: string;
  const stub = (name: string, lines: string[]) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${lines.join('\n')}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  const env = (extra: Record<string, string> = {}) => ({
    PATH: `${dir}:/usr/bin:/bin`, OUT: join(dir, 'out'), TMPDIR: dir, ...RUN, ...extra,
  });
  const calls = () => (existsSync(join(dir, 'out.calls')) ? readFileSync(join(dir, 'out.calls'), 'utf8').split('\n').filter(Boolean) : []);
  const tlsDir = () => readFileSync(join(dir, 'out.tlsdir'), 'utf8').trim();
  const run = (extra: Record<string, string> = {}) => {
    const result = spawnSync('bash', [SCRIPT], { env: env(extra), encoding: 'utf8', timeout: 60_000 });
    return { status: result.status, out: `${result.stdout}${result.stderr}` };
  };

  /** Teardown happened: this project's last compose call is `down -v --remove-orphans`, then its scoped image removal; no dir left. */
  const expectCleanedUp = () => {
    const all = calls();
    const compose = all.filter((line) => line.includes('docker compose '));
    expect(compose[compose.length - 1]).toBe(`${COMPOSE} --profile migrate down -v --remove-orphans`);
    const down = all.lastIndexOf(compose[compose.length - 1]);
    expect(all.indexOf(`[${PROJECT}] docker image rm staging-happycmdb/api-server:${PROJECT}`)).toBeGreaterThan(down);
    // Every call belongs to this run's project and never to another one.
    expect(all.filter((line) => line.startsWith('[') && !line.startsWith(`[${PROJECT}] `))).toEqual([]);
    expect(tlsDir().startsWith(dir)).toBe(true); // the directory the script made (not an empty value that trivially does not exist)
    expect(existsSync(tlsDir())).toBe(false);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hap3751-'));
    stub('docker', DOCKER_STUB);
    stub('openssl', OPENSSL_STUB);
    stub('sudo', SUDO_STUB);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('a clean run passes every assertion in order, with the TLS layout and switches the compose file reads', () => {
    const result = run();
    expect({ status: result.status, out: result.out.trim().split('\n').pop() }).toEqual({ status: 0, out: 'Disposable PostgreSQL TLS proof passed' });
    const compose = calls().filter((line) => line.includes('docker compose ')).map((line) => line.replace(`${COMPOSE} `, ''));
    expect(compose.slice(0, -1).map((line) => line.split(' ').slice(0, 5).join(' '))).toEqual([
      'up -d --wait postgres',
      'logs --no-color postgres',
      'exec -T postgres psql -X',
      'build api-server',
      'run --rm app-login',
      'run --rm --no-deps app-login-password',
      'run --rm --no-deps migrator',
      'up -d --no-build --wait --wait-timeout',
      'exec -T api-server node -e',
      'exec -T -e PROOF_CA=fake--out api-server',
      'exec -T api-server id -u',
      'exec -T api-server test -r',
      'exec -T api-server ls -A',
    ]);
    expectCleanedUp();
    // The directory the postgres service mounts: dir and ca/ 0755, certificate and CA 0644, key 0600; ca/ holds only the CA.
    const user = spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim();
    expect(readFileSync(join(dir, 'out.layout'), 'utf8').trim().split('\n')).toEqual([
      `755 ${user} ${tlsDir()}`,
      `755 ${user} ${tlsDir()}/ca`,
      `644 ${user} ${tlsDir()}/server.crt`,
      `600 ${user} ${tlsDir()}/server.key`,
      `644 ${user} ${tlsDir()}/ca/ca.crt`,
      'ca/: ca.crt ',
      'env: on verify-full /tls/ca.crt',
    ]);
    expect(calls()).toContain(`sudo -n chown 70:70 ${tlsDir()}/server.key`);
  });

  // AC1/AC2/AC3: each assertion has its own fixed message, so a case cannot pass because an earlier step failed instead.
  const failureCases: [string, Record<string, string>, string][] = [
    ['postgres reports ssl off', { SSL_SETTING: 'off' }, 'postgres ssl setting is \'off\''],
    ['postgres logs a certificate error', { PG_LOG_ERROR: '1' }, 'postgres log reports a certificate problem'],
    ['app-login fails under verify-full', { FAIL_ONESHOT: 'app-login' }, 'app-login failed under verify-full'],
    ['app-login-password fails under verify-full', { FAIL_ONESHOT: 'app-login-password' }, 'app-login-password failed under verify-full'],
    ['the migrator fails under verify-full', { FAIL_ONESHOT: 'migrator' }, 'migrator failed under verify-full'],
    ['pg_stat_ssl cannot be read over the mounted CA', { FAIL_SSL: '1' }, 'pg_stat_ssl with the mounted CA'],
    ['pg_stat_ssl reports ssl false', { SSL_FALSE: '1' }, 'pg_stat_ssl with the mounted CA'],
    ['a wrong CA is accepted', { WRONG_CA_OK: '1' }, 'a connection trusting a wrong CA was not refused'],
    ['a wrong CA is refused for another reason', { WRONG_CODE: 'CERT_HAS_EXPIRED' }, 'a connection trusting a wrong CA was not refused'],
    ['the api-server does not run as uid 1001', { API_UID: '0' }, "api-server runs as uid '0'"],
    ['the api-server cannot read the CA', { CA_UNREADABLE: '1' }, 'api-server cannot read /tls/ca.crt'],
    ['server.key is visible in the client mount', { LEAK_KEY: '1' }, "holds 'ca.crt\nserver.key'"],
  ];
  it.each(failureCases)('%s: exits non-zero with its own message and still tears down', (_name, extra, message) => {
    const result = run(extra);
    expect(result.status).not.toBe(0);
    expect(result.out).toContain(`FAIL: `);
    expect(result.out).toContain(message);
    expectCleanedUp();
  });

  it('a failing pg_stat_ssl exec stops before the wrong-CA check and the uid check', () => {
    run({ FAIL_SSL: '1' });
    expect(calls().filter((line) => line.includes('PROOF_CA=') || line.includes('id -u'))).toEqual([]);
    expectCleanedUp();
  });

  it('without GITHUB_RUN_ID the script refuses to start and makes no docker call', () => {
    const result = spawnSync('bash', [SCRIPT], { env: { PATH: env().PATH, OUT: env().OUT, TMPDIR: dir }, encoding: 'utf8', timeout: 60_000 });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('CI only');
    expect(calls()).toEqual([]);
  });

  it('without sudo the key is chowned and the directory removed through the one-off container fallback', () => {
    const result = run({ SUDO_FAIL: '1' });
    expect(result.status).toBe(0);
    expect(calls().filter((line) => line.includes('docker run '))).toEqual([
      expect.stringMatching(new RegExp(`^\\[${PROJECT}\\] docker run --rm --entrypoint chown -v ${tlsDir()}:/hostdir \\S+ 70:70 /hostdir/server\\.key$`)),
    ]);
    expectCleanedUp();
  });

  it('an interrupt (SIGINT to the script\'s process group) during the pg_stat_ssl check exits non-zero and tears down', async () => {
    const child = spawn('bash', [SCRIPT], { env: env({ BLOCK_SSL: '1' }), detached: true }); // own group: the signal below reaches only it
    let out = '';
    const blocked = Promise.withResolvers<void>();
    const collect = (data: Buffer) => {
      out += data;
      if (out.includes('TLS BLOCKED')) blocked.resolve();
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const closed = once(child, 'close');
    // A script that dies before reaching the check must fail the test now, not after the timeout.
    await Promise.race([blocked.promise, closed.then(([code]) => { throw new Error(`script exited ${code} before the pg_stat_ssl check`); })]);
    process.kill(-child.pid!, 'SIGINT');
    const [status] = await closed;
    expect(status).toBe(130);
    expectCleanedUp();
  }, 60_000);

  it('a SIGTERM to the process group exits 143 and tears down', async () => {
    const child = spawn('bash', [SCRIPT], { env: env({ BLOCK_SSL: '1' }), detached: true });
    const blocked = Promise.withResolvers<void>();
    child.stderr.on('data', (data: Buffer) => {
      if (String(data).includes('TLS BLOCKED')) blocked.resolve();
    });
    child.stdout.resume();
    const closed = once(child, 'close');
    // A script that dies before reaching the check must fail the test now, not after the timeout.
    await Promise.race([blocked.promise, closed.then(([code]) => { throw new Error(`script exited ${code} before the pg_stat_ssl check`); })]);
    process.kill(-child.pid!, 'SIGTERM');
    const [status] = await closed;
    expect(status).toBe(143);
    expectCleanedUp();
  }, 60_000);
});

// AC4: ci-rollup's own shell, as GitHub would run it for a pull request.
describe('HAP-3751: ci-rollup requires staging-postgres-tls', () => {
  type Step = { name?: string; run?: string; env?: Record<string, string> };
  type Job = { needs?: string[]; permissions?: Record<string, string>; steps: Step[] };
  const workflow = parse(readFileSync(WORKFLOW, 'utf8')) as { jobs: Record<string, Job> };
  const rollup = workflow.jobs['ci-rollup'];
  const step = rollup.steps.find((candidate) => candidate.name === 'Publish ci-rollup/test commit status')!;
  const script = step.run!.replaceAll('${{ github.event_name }}', 'pull_request').replaceAll('${{ github.repository }}', 'o/r');
  const resultVars = Object.keys(step.env!).filter((name) => name.endsWith('_RESULT'));

  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hap3751-rollup-'));
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\nfor a in "$@"; do echo "$a"; done >> "$OUT.gh"\n');
    chmodSync(join(dir, 'gh'), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const post = (overrides: Record<string, string>) => {
    const environment: Record<string, string> = {
      PATH: `${dir}:/usr/bin:/bin`, OUT: join(dir, 'out'), HEAD_SHA: 'a'.repeat(40), GH_TOKEN: 'fake-token', RUN_URL: 'https://example.invalid/run',
      ...Object.fromEntries(resultVars.map((name) => [name, 'success'])),
      ...overrides,
    };
    const result = spawnSync('bash', ['-c', script], { env: environment, encoding: 'utf8', timeout: 30_000 });
    const args = readFileSync(join(dir, 'out.gh'), 'utf8').split('\n');
    const field = (name: string) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
    return { status: result.status, state: field('state'), description: field('description') };
  };

  it('is wired to the job: in needs, result forwarded, only contents: read, runs the script', () => {
    expect(script).not.toContain('${{');
    expect(rollup.needs).toContain('staging-postgres-tls');
    expect(step.env!.STAGING_POSTGRES_TLS_RESULT).toBe('${{ needs.staging-postgres-tls.result }}');
    expect(workflow.jobs['staging-postgres-tls'].permissions).toEqual({ contents: 'read' });
    expect(workflow.jobs['staging-postgres-tls'].steps.map((candidate) => candidate.run).filter(Boolean)).toEqual(['bash deploy/test-staging-postgres-tls.sh']);
  });

  it('posts success when every gate, staging-postgres-tls included, succeeded', () => {
    expect(post({})).toEqual({ status: 0, state: 'success', description: 'all required gates passed' });
  });

  it.each(['failure', 'cancelled', 'skipped'])('posts failure naming staging-postgres-tls when its result is %s', (result) => {
    const posted = post({ STAGING_POSTGRES_TLS_RESULT: result });
    expect(posted.status).not.toBe(0);
    expect(posted.state).toBe('failure');
    expect(posted.description).toBe(`test gates failed: staging-postgres-tls=${result}`);
  });
});
