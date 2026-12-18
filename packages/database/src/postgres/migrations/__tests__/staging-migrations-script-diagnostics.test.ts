// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// The hosted `Staging Migration Contract` job (deploy/test-staging-migrations.sh) once failed on main with exit 255 and no output
// at all (run 45482752034): the compose dry-run plan is captured into a variable, so under `set -e` a failing compose ended the
// script silently. A failing dry-run must now name its status and print compose's own output. The `docker` here is a stub on PATH
// that answers the service listings the script reads and fails the dry-run the way an unreachable registry does. The profile
// listing arrives in two writes, as a loaded runner can deliver it: the script must read it whole instead of letting `grep -q`
// close the pipe on the first match (SIGPIPE to the writer is exit 141 under pipefail, seen as a Coverage Report failure).
// The same stub also proves the one-shot guards (HAP-3713 finding 5): STUB_DEFAULT_SERVICES and STUB_PROFILE_SERVICES reshape the
// listings so each of app-login, app-login-password and migrator must stop the script at its guard, before the dry-run.
import { spawnSync } from 'child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const script = join(__dirname, '../../../../../../deploy/test-staging-migrations.sh');

const oneShots = ['app-login', 'app-login-password', 'migrator'];
const defaultProfileServices = ['api-server', 'app-login', 'app-login-password', 'migrator', 'postgres'];

describe('deploy/test-staging-migrations.sh with a stub docker', () => {
  let bin: string;
  beforeAll(() => {
    bin = mkdtempSync(join(tmpdir(), 'fake-docker-'));
    const docker = join(bin, 'docker');
    writeFileSync(docker, `#!/usr/bin/env bash
args="$*"
case "$args" in
  *--dry-run*) echo 'fake-registry: manifest unknown' >&2; exit 255 ;;
  *--profile*config*--services*)
    read -ra profile <<<"\${STUB_PROFILE_SERVICES:-api-server app-login app-login-password migrator postgres}"
    printf '%s\\n' "\${profile[@]:0:2}"; sleep 0.3; printf '%s\\n' "\${profile[@]:2}" ;;
  *config*--services*) printf '%s\\n' \${STUB_DEFAULT_SERVICES:-api-server postgres} ;;
  *) exit 99 ;;
esac
`);
    chmodSync(docker, 0o755);
  });
  afterAll(() => rmSync(bin, { recursive: true, force: true }));

  const runScript = (extraEnv: Record<string, string> = {}) =>
    spawnSync('bash', [script], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1', ...extraEnv },
    });

  it('exits non-zero and reports the dry-run status and compose output instead of failing silently', () => {
    const run = runScript();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('exit status 255');
    expect(run.stderr).toContain('fake-registry: manifest unknown');
  });

  describe('default-listing guard', () => {
    it.each(oneShots)('stops at the guard when the default services include %s', name => {
      const run = runScript({ STUB_DEFAULT_SERVICES: `api-server postgres ${name}` });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(`Default compose services unexpectedly include ${name}`);
      expect(run.stderr).not.toContain('compose --dry-run up failed');
    });
  });

  describe('profile-listing guard', () => {
    it.each(oneShots)('stops at the guard when the migrate profile lacks %s', name => {
      const run = runScript({ STUB_PROFILE_SERVICES: defaultProfileServices.filter(s => s !== name).join(' ') });
      expect(run.status).toBe(1);
      // The script exits silently at this guard: any stderr means it stopped elsewhere (the default-listing guard or the dry-run).
      expect(run.stderr).toBe('');
    });
  });
});
