/**
 * HAP-931: npm 12 blocks dependency install scripts unless package.json
 * `allowScripts` approves them. Only bcrypt (native binding, runtime dependency
 * of api-server) and esbuild are approved; the npm12-install job proves the
 * policy against a real `npm ci`, and must run with a read-only token because
 * it executes third-party install scripts.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { parse } from 'yaml';

const ROOT = resolve(__dirname, '../../..');

type Step = { name?: string; run?: string; uses?: string; env?: Record<string, string> };
type Job = {
  permissions?: unknown;
  env?: Record<string, string>;
  needs?: string[];
  steps?: Step[];
};
type Workflow = { jobs: Record<string, Job> };

const workflow = parse(readFileSync(resolve(ROOT, '.github/workflows/test.yml'), 'utf8')) as Workflow;
const packageJson = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
  allowScripts?: Record<string, boolean>;
};

const npm12Job = workflow.jobs['npm12-install'];
const steps = npm12Job?.steps ?? [];
const stepIndex = (pattern: RegExp): number => steps.findIndex((step) => pattern.test(step.run ?? ''));

describe('npm12-install job in .github/workflows/test.yml', () => {
  it('exists, with a read-only token and the ESM test flag', () => {
    expect(npm12Job).toBeDefined();
    expect(npm12Job.permissions).toEqual({ contents: 'read' });
    expect(npm12Job.env?.NODE_OPTIONS).toBe('--experimental-vm-modules');
  });

  it('installs exactly npm 12.2.0, then npm ci, then loads bcrypt and esbuild', () => {
    const installNpm = stepIndex(/npm install -g npm@12\.2\.0(\s|$)/);
    const ci = stepIndex(/^npm ci$/m);
    const bcrypt = stepIndex(/require\('bcrypt'\)/);
    const esbuild = stepIndex(/require\('esbuild'\)/);

    expect(installNpm).toBeGreaterThanOrEqual(0);
    expect(ci).toBeGreaterThan(installNpm);
    expect(bcrypt).toBeGreaterThan(ci);
    expect(esbuild).toBeGreaterThan(ci);
  });

  it('is gated by ci-rollup like the other plain gates', () => {
    const rollup = workflow.jobs['ci-rollup'];
    const publish = (rollup.steps ?? []).find((step) => step.env?.NPM12_INSTALL_RESULT !== undefined);

    expect(rollup.needs).toContain('npm12-install');
    expect(publish?.env?.NPM12_INSTALL_RESULT).toBe('${{ needs.npm12-install.result }}');
    expect(publish?.run).toContain('[ "$NPM12_INSTALL_RESULT" = "success" ] &&');
    expect(publish?.run).toContain('failures+=("npm12-install=$NPM12_INSTALL_RESULT")');
  });
});

describe('package.json allowScripts (npm 12 install-script policy)', () => {
  const approved = Object.entries(packageJson.allowScripts ?? {})
    .filter(([, allowed]) => allowed === true)
    // Keys are `name` or pinned `name@version`; a scoped name starts with `@`.
    .map(([key]) => key.replace(/^(@?[^@]+)@.*$/, '$1'))
    .sort();

  it('approves exactly bcrypt and esbuild', () => {
    expect(approved).toEqual(['bcrypt', 'esbuild']);
  });

  it('keeps every other install-script package blocked', () => {
    for (const blocked of [
      '@scarf/scarf',
      '@apollo/protobufjs',
      'protobufjs',
      'cpu-features',
      'ssh2',
      'msgpackr-extract',
    ]) {
      expect(approved).not.toContain(blocked);
    }
  });
});
