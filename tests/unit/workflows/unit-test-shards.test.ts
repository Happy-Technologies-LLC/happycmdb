/**
 * The unit suite runs as jest shards in the `unit-tests` matrix: no shard may be left out of the run, and ci-rollup
 * must fail unless every one of them succeeded (GitHub reports a matrix job as success only then).
 */
import { postRollup, rollup, rollupStep, workflow } from './ci-rollup';

const job = workflow.jobs['unit-tests'];
const shards = job.strategy!.matrix.shard;
const run = job.steps.filter((step) => step.run?.startsWith('npm run test:unit'));

describe('unit test shards', () => {
  it('runs every shard of the whole unit suite, one matrix job each', () => {
    expect(run.map((step) => [step.if, step.run])).toEqual([
      [undefined, `npm run test:unit -- --coverage --shard=\${{ matrix.shard }}/${shards.length}`],
    ]);
    expect(shards).toEqual(Array.from({ length: shards.length }, (_, index) => index + 1));
    // Another matrix axis would repeat the shards rather than split them.
    expect(Object.entries(job.strategy!.matrix).filter(([key]) => key !== 'shard').map(([, values]) => values.length)).toEqual([1]);
    expect(job.strategy!['fail-fast']).toBe(false);
  });

  it('runs each step that is limited to one shard on a shard that exists', () => {
    const limited = job.steps.filter((step) => step.if?.includes('matrix.shard'));
    expect(limited.length).toBeGreaterThan(0);
    for (const step of limited) expect(shards.map((shard) => `matrix.shard == ${shard}`)).toContain(step.if);
  });

  it('lets no failed shard report success', () => {
    expect(job).not.toHaveProperty('continue-on-error');
  });

  it('uploads each shard\'s results under its own name', () => {
    const uploads = job.steps.filter((step) => step.uses?.startsWith('actions/upload-artifact'));
    expect(uploads.map((step) => step.with!.name)).toEqual(['unit-test-results-${{ matrix.shard }}']);
  });

  it.each(['failure', 'cancelled', 'skipped', ''])('fails ci-rollup when the unit-tests result is "%s"', (result) => {
    expect(rollup.needs).toContain('unit-tests');
    expect(rollupStep.env!.UNIT_TESTS_RESULT).toBe('${{ needs.unit-tests.result }}');
    const posted = postRollup({ UNIT_TESTS_RESULT: result });
    expect(posted).toEqual({ status: 1, state: 'failure', description: `test gates failed: unit-tests=${result}` });
  });
});
