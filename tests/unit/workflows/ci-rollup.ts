/**
 * The test workflow's jobs, and ci-rollup's own shell run as GitHub would run it for a pull request, under a stub `gh`.
 */
import { spawnSync } from 'child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { parse } from 'yaml';

type Step = { name?: string; if?: string; run?: string; uses?: string; with?: Record<string, string>; env?: Record<string, string> };
type Job = {
  needs?: string[];
  permissions?: Record<string, string>;
  strategy?: { 'fail-fast'?: boolean; matrix: Record<string, Array<string | number>> };
  steps: Step[];
};

export const workflow = parse(readFileSync(resolve(__dirname, '../../../.github/workflows/test.yml'), 'utf8')) as {
  jobs: Record<string, Job>;
};
export const rollup = workflow.jobs['ci-rollup'];
export const rollupStep = rollup.steps.find((candidate) => candidate.name === 'Publish ci-rollup/test commit status')!;
export const rollupScript = rollupStep.run!.replaceAll('${{ github.event_name }}', 'pull_request').replaceAll('${{ github.repository }}', 'o/r');

/** Runs the rollup with every gate successful except the overridden results, and returns what it posted. */
export function postRollup(overrides: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-rollup-'));
  try {
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\nfor a in "$@"; do echo "$a"; done >> "$OUT.gh"\n');
    chmodSync(join(dir, 'gh'), 0o755);
    const resultVars = Object.keys(rollupStep.env!).filter((name) => name.endsWith('_RESULT'));
    const environment: Record<string, string> = {
      PATH: `${dir}:/usr/bin:/bin`, OUT: join(dir, 'out'), HEAD_SHA: 'a'.repeat(40), GH_TOKEN: 'fake-token', RUN_URL: 'https://example.invalid/run',
      ...Object.fromEntries(resultVars.map((name) => [name, 'success'])),
      ...overrides,
    };
    const result = spawnSync('bash', ['-c', rollupScript], { env: environment, encoding: 'utf8', timeout: 30_000 });
    const args = readFileSync(join(dir, 'out.gh'), 'utf8').split('\n');
    const field = (name: string) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
    return { status: result.status, state: field('state'), description: field('description') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
