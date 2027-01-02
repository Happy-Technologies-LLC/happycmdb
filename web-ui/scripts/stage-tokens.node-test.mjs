// HAP-3268: the DS Stage and web-ui's estate maps read `--hh-stage-*` custom properties that only the design system's
// `ai.css` declares. The DS `./ai` barrel imports it, and since DS 1.3.0 the package lists that barrel in `sideEffects`,
// so the bundler keeps the stylesheet because `EstateHub` imports `Stage` from `./ai`; web-ui imports no DS file by path
// for it. jsdom applies no stylesheet, so this runs the real `vite build` (in memory) and reads the emitted CSS:
//   node --test web-ui/scripts/stage-tokens.node-test.mjs     (npm run test:scripts --workspace=web-ui)
// Named `*.node-test.mjs`, not `*.test.mjs`, so check-test-discovery.mjs (vitest files only) leaves it alone.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { designSystemDir } from './lib/find-bin.mjs';

const webUi = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Every `--hh-stage-*` property the installed design system declares. */
function dsStageTokens() {
  const css = readFileSync(path.join(designSystemDir(webUi), 'src/ai/ai.css'), 'utf8');
  return [...new Set([...css.matchAll(/(--hh-stage-[a-z0-9-]+)\s*:/g)].map((m) => m[1]))];
}

async function builtCss() {
  const result = await build({
    root: webUi,
    logLevel: 'silent',
    build: { write: false, sourcemap: false, reportCompressedSize: false },
  });
  return [result].flat()
    .flatMap((o) => o.output)
    .filter((f) => f.type === 'asset' && f.fileName.endsWith('.css'))
    .map((f) => String(f.source))
    .join('\n');
}

describe('built web-ui CSS', () => {
  it('declares every --hh-stage-* token of the installed design system', async () => {
    const tokens = dsStageTokens();
    assert.ok(tokens.length > 0, 'no --hh-stage-* token found in the design system ai.css');
    const css = await builtCss();
    const missing = tokens.filter((t) => !new RegExp(`${t}\\s*:`).test(css));
    assert.deepEqual(missing, []);
  });
});
