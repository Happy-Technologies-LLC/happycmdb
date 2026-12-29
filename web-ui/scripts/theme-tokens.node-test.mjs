// HAP-1922: the legacy radius, display-font and accent-text variables follow the design system's `--hh-*` tokens, which
// exist under `.hh-theme` only. jsdom applies no stylesheet, so this runs the real `vite build` (in memory) and runs the
// cascade over the emitted CSS for the elements the app renders:
//   node --test web-ui/scripts/theme-tokens.node-test.mjs     (npm run test:scripts --workspace=web-ui)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import postcss from 'postcss';
import { build } from 'vite';
import { designSystemDir } from './lib/find-bin.mjs';

const webUi = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

/** Specificity as one comparable number. Covers the simple selectors that declare tokens; anything else throws. */
function specificity(selector) {
  assert.ok(!/:(where|has)\(|\([^)]*,/.test(selector), `unsupported selector: ${selector}`);
  let rest = selector.replace(/:(not|is)\(/g, ' ').replaceAll(')', ' ');
  const take = (pattern) => {
    const found = rest.match(pattern)?.length ?? 0;
    rest = rest.replace(pattern, ' ');
    return found;
  };
  const attributes = take(/\[[^\]]*\]/g);
  const ids = take(/#[\w-]+/g);
  const classes = take(/\.[\w-]+|:[\w-]+/g);
  const types = take(/[a-z][\w-]*/gi);
  return ids * 1_000_000 + (attributes + classes) * 1_000 + types;
}

/** `computed(element, name)`: the value of a custom property after cascade, inheritance and `var()` substitution. */
function cascade(css) {
  const sheet = postcss.parse(css);
  const layers = [];
  sheet.walkAtRules('layer', (at) => {
    for (const name of at.params.split(',').map((n) => n.trim())) {
      if (!layers.includes(name)) layers.push(name);
    }
  });
  const declarations = new Map();
  let order = 0;
  sheet.walkDecls(/^--/, (decl) => {
    const rule = decl.parent;
    if (rule.type !== 'rule') return; // @property descriptors and the like
    let layer = Infinity; // unlayered beats every layer
    let conditional = false;
    for (let node = rule.parent; node.type !== 'root'; node = node.parent) {
      if (node.type === 'atrule' && node.name === 'layer') layer = layers.indexOf(node.params.trim());
      else conditional = true;
    }
    if (!declarations.has(decl.prop)) declarations.set(decl.prop, []);
    declarations.get(decl.prop).push({ rule, value: decl.value, important: decl.important, layer, conditional, order: order++ });
  });

  function winner(element, name) {
    let best;
    for (const d of declarations.get(name) ?? []) {
      const matching = d.rule.selectors.filter((s) => !s.includes('::') && element.matches(s));
      if (matching.length === 0) continue;
      // Fail closed on what this resolver does not model.
      assert.ok(!d.conditional && !d.important, `${name}: conditional or !important declaration on ${d.rule.selector}`);
      const rank = [d.layer, Math.max(...matching.map(specificity)), d.order];
      const differs = best && rank.findIndex((v, i) => v !== best.rank[i]);
      if (!best || rank[differs] > best.rank[differs]) best = { rank, value: d.value };
    }
    return best?.value;
  }

  // `var()` resolves on the element that declares the property, and descendants inherit that result.
  function computed(element, name) {
    if (!element) return undefined;
    const value = winner(element, name);
    return value === undefined ? computed(element.parentElement, name) : substitute(element, value);
  }

  function substitute(element, value) {
    const start = value.indexOf('var(');
    if (start === -1) return value.trim();
    let depth = 0;
    let comma = -1;
    let end = start + 3;
    for (; end < value.length; end++) {
      if (value[end] === '(') depth++;
      else if (value[end] === ')' && --depth === 0) break;
      else if (value[end] === ',' && depth === 1 && comma === -1) comma = end;
    }
    const name = value.slice(start + 4, comma === -1 ? end : comma).trim();
    let replacement = computed(element, name);
    if (replacement === undefined && comma !== -1) replacement = substitute(element, value.slice(comma + 1, end));
    // No value and no fallback: the whole declaration is invalid.
    if (replacement === undefined) return undefined;
    return substitute(element, value.slice(0, start) + replacement + value.slice(end + 1));
  }

  return computed;
}

/** The design system's own dark declarations, read from the installed package. */
function dsDarkTokens() {
  const tokens = {};
  postcss
    .parse(readFileSync(path.join(designSystemDir(webUi), 'src/theme.css'), 'utf8'))
    .walkRules((rule) => {
      if (rule.selector !== ".hh-theme[data-theme='dark']") return;
      rule.walkDecls(/^--/, (decl) => {
        tokens[decl.prop] = decl.value;
      });
    });
  return tokens;
}

/** WCAG 2 relative luminance of a `#rgb` or `#rrggbb` colour. */
function luminance(colour) {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(colour ?? '')?.[1];
  assert.ok(hex, `not an opaque hex colour: ${colour}`);
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex;
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(full.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

const RADII = ['sm', 'md', 'lg', 'xl'];
const ACCENT_TEXT = ['--accent-text', '--hh-accent-text', '--info', '--text-link', '--color-accent-text'];
const ACCENT_TEXT_HOVER = ['--accent-text-hover', '--hh-accent-text-hover'];

describe('built web-ui theme tokens', () => {
  let computed;
  let root;
  const themed = {};

  before(async () => {
    computed = cascade(await builtCss());
    const { document } = new Window();
    root = document.documentElement;
    for (const theme of ['light', 'dark']) {
      // As ThemeContext renders it: the HappyTheme wrapper and the portal root are both `.hh-theme[data-theme]`.
      themed[theme] = document.createElement('div');
      themed[theme].className = 'hh-theme';
      themed[theme].setAttribute('data-theme', theme);
      document.body.appendChild(themed[theme]);
    }
  });

  it('gives primary text at least 4.5:1 on the card surface in the light and dark themes', () => {
    for (const theme of ['light', 'dark']) {
      const text = computed(themed[theme], '--hh-text-primary');
      // Design-system Cards and the chart tooltips draw on --hh-surface-fill; `bg-card` surfaces draw on --white.
      for (const surface of ['--hh-surface-fill', '--white']) {
        const card = computed(themed[theme], surface);
        const ratio = contrast(text, card);
        assert.ok(ratio >= 4.5, `${theme}: ${text} on ${surface} ${card} is ${ratio.toFixed(2)}:1`);
      }
    }
  });

  it('gives light accent text at least 4.5:1 on white and on the page background', () => {
    const page = computed(themed.light, '--hh-bg-page');
    assert.equal(computed(themed.light, '--warm-bg'), page);
    for (const name of [...ACCENT_TEXT, ...ACCENT_TEXT_HOVER]) {
      const colour = computed(themed.light, name);
      for (const background of ['#ffffff', page]) {
        const ratio = contrast(colour, background);
        assert.ok(ratio >= 4.5, `${name} ${colour} on ${background} is ${ratio.toFixed(2)}:1`);
      }
    }
  });

  for (const theme of ['light', 'dark']) {
    it(`takes the design-system radii and display font in the ${theme} theme`, () => {
      const pairs = [...RADII.map((s) => [`--radius-${s}`, `--hh-radius-${s}`]), ['--font-display', '--hh-display']];
      for (const [legacy, ds] of pairs) {
        const expected = computed(themed[theme], ds);
        assert.ok(expected, `${ds} is empty`);
        assert.equal(computed(themed[theme], legacy), expected, legacy);
      }
      assert.ok(computed(themed[theme], '--radius-2xl'), '--radius-2xl is empty');
    });
  }

  it('keeps every radius and the display font defined outside .hh-theme', () => {
    for (const name of [...[...RADII, '2xl'].map((s) => `--radius-${s}`), '--font-display']) {
      assert.ok(computed(root, name), `${name} is empty on :root`);
    }
  });

  it("leaves dark accent text on the design system's dark values", () => {
    const ds = dsDarkTokens();
    for (const [names, token] of [
      [['--accent-text', '--hh-accent-text', '--info', '--text-link'], '--hh-accent-text'],
      [ACCENT_TEXT_HOVER, '--hh-accent-text-hover'],
    ]) {
      assert.ok(ds[token], `no dark ${token} in the design system theme.css`);
      for (const name of names) assert.equal(computed(themed.dark, name), ds[token], name);
    }
    // The dark block restates no `--color-accent-text`, so it keeps the `:root` value: the light rule must not reach it.
    assert.equal(computed(themed.dark, '--color-accent-text'), computed(root, '--color-accent-text'));
  });
});
