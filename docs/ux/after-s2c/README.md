# UX-4b S2c: Estate Orbit with three.js (HAP-1952, parent HAP-1252)

The Orbit view of the estate hub renders with three.js (design freeze N1, option a): a canvas in the DS `Stage`
background layer, loaded as its own lazy chunk. When WebGL is missing, cannot start, is lost, or the chunk cannot be
loaded, the static SVG Orbit from S2 renders instead, unchanged. The Graph (Cytoscape) and List views are unchanged.

## How it is built

- `three` 0.170.0 (exact pin) and `@types/three` 0.170.0 (dev), in `web-ui/package.json`; the lockfile is the repo-root
  `package-lock.json` (web-ui is an npm workspace and has no lockfile of its own). The lockfile change is additive:
  `three`, `@types/three` and the five type-only or small packages `@types/three` brings in.
- `EstateHub.tsx` `OrbitView` picks the renderer. `webglAvailable()` (one probe context per page, released at once)
  decides; `import('./OrbitStage')` runs only when it is true. The SVG Orbit shows while the chunk loads and stays if the
  import rejects.
- `OrbitStage.tsx` is the only importer of `three`. It draws the frozen `orbitLayout` geometry (`lib/estate.ts`, not
  modified) through an orthographic camera that frames the viewBox with the same `xMidYMid slice` fit as the SVG, so the
  two renderers put every dot in the same place. Colours are the DS tokens read from the mounted canvas (any CSS colour
  syntax, through a 1x1 canvas), re-read when `data-theme` changes on the nearest themed ancestor.
- `orbit-pick.ts` is the picking module: pure functions over the 2-D layout (fit, visible box, circle hit test with a
  4 px reach). A click or hover never touches WebGL state. A click calls the same `onOpen` as the SVG dots
  (`/cis/:id`).
- Rendering is on demand: mount, resize, hover change, filter change and theme change. There is no animation loop and
  nothing moves, so `prefers-reduced-motion` has nothing to switch off.
- Keyboard access (ME16) is kept on the canvas: a transparent SVG over it holds one `role="button"` per dot (same
  slice fit, no pointer events), Tab reaches each, Enter or Space opens the CI, and a focused dot is drawn with the
  hover ring. The SVG fallback keeps its own per-dot buttons. Hovering a dot shows its name as the native tooltip.

## Screenshots

Captured from the built page (`vite build`, headless Chromium 153) against mocked reads, 72 CIs and 30 relationships.
WebGL ON used software GL: `--use-angle=swiftshader --enable-unsafe-swiftshader --ignore-gpu-blocklist` (renderer
`ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)`). WebGL OFF used
`--disable-gpu --disable-webgl --disable-3d-apis`.

| File | Shows |
|---|---|
| `50-orbit-webgl-light.png`, `50-orbit-webgl-dark.png` | the three.js Orbit, light and dark theme |
| `51-orbit-webgl-hover-dark.png` | pointer over the first service dot: highlight ring, tooltip "checkout" |
| `52-orbit-svg-fallback-webgl-off.png` | WebGL disabled: the SVG Orbit, no canvas |
| `53-orbit-webgl-*-as-shipped-no-stage-tokens.png` | the same page without the workaround below |

**The DS Stage tokens are missing from the shipped CSS (pre-existing, not changed here).** `@happy-technologies/design-system/ai`
imports `ai.css` (the `--hh-stage-*` tokens) from its `ai/index.ts` barrel; the build resolves `Stage` straight to
`Stage.tsx`, so `ai.css` is never bundled (`index-*.css` has no `--hh-stage-ink`, `--hh-stage-text` or
`--hh-stage-glass-active` definition, on `origin/main` too). Shots `50` to `52` apply `ai.css` through a throwaway
init script to show the intended look; shot `53` is the page as built. In the as-built page the Stage has no navy
gradient and the SVG Orbit already loses its ring and edge strokes and paints the Infra dots black. The three.js Orbit
falls back to the canvas's own text colour for a missing token (edges and rings at 18 % alpha), so it stays legible in
both cases. Fixing the token import belongs in the DS package or in `web-ui/src/index.css`, outside this slice.

## Measured sizes (Vite build output, gzip level 9)

Baseline: `origin/main` (`d4aec907`). Branch: this PR. Same node (v22.23.2), same npm install of the lockfile.
Entry set = the files `index.html` loads (script, the react, query and ui vendor chunks, CSS, logo). Script: a throwaway reader of
`dist/.vite/manifest.json` and `index.html`.

| Measure | Baseline | Branch | Delta | Bound |
|---|---|---|---|---|
| Entry file set (names without hash) | `index`, `react-vendor`, `query-vendor`, `ui-vendor`, CSS, `logo.svg` | identical | none | unchanged |
| Entry set, total gzip | 361,864 B | 361,863 B | -1 B | at most +128 B |
| Entry chunk `index-*.js` | 225,476 B raw / 70,580 B gzip | 225,485 B raw / 70,579 B gzip | +9 B raw / -1 B gzip | included above |
| `Dashboard-*.js` | 19,388 B raw / 6,895 B gzip | 20,426 B raw / 7,332 B gzip | +437 B gzip | included below |
| Dashboard chunk plus its static imports, gzip | 507,103 B | 507,539 B | +436 B | at most +2,048 B |
| New lazy chunk `OrbitStage-*.js` (three.js + orbit) | none | 473,590 B raw / 120,240 B gzip | lazy only | not on first load |

`WebGLRenderer` appears in exactly one built file, `OrbitStage-*.js`; no entry or Dashboard file contains it.

## Browser checks

Built `dist` served by a throwaway Node server that sends the production CSP from `web-ui/nginx.conf`
(`default-src 'self'; script-src 'self'; ...`, read from the file) on every response, with `securitypolicyviolation`
and console errors recorded by a throwaway CDP driver.

| Pass | WebGL context | `canvas` Orbit | SVG Orbit | CSP violations | Console errors |
|---|---|---|---|---|---|
| ON, light | yes (SwiftShader) | 1 | 0 | 0 | 0 |
| ON, dark | yes (SwiftShader) | 1 | 0 | 0 | 0 |
| OFF, light | no | 0 | 1 | 0 | 0 |

In the ON pass a pointer move onto the first service dot set the tooltip to `checkout`, and a click there navigated
to `/cis/service-0`: the 2-D hit test agrees with what the canvas draws.

**Not verified: the CSP header from the shipped nginx image.** The lane host has no Docker (`docker` is not installed,
no socket), so `infrastructure/docker/Dockerfile.web` was not built and `curl -sI` against the real image was not run.
The table above proves the page and the lazy chunk run under that policy; it does not prove the image serves the
header on `/` and on the chunk URL. By reading `web-ui/nginx.conf`: `/` falls to `location /` and inherits the
server-level `add_header` set, and the chunk (`.js`) matches the static-asset location, which repeats the same
`Content-Security-Policy` line, so both should carry it. That is a reading, not a measurement.
