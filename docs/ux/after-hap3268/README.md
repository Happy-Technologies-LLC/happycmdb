# HAP-3268: bundle the design-system AI stage tokens in web-ui

The Estate Stage, `OrbitMap` and `GraphMap` read `--hh-stage-*` custom properties (`--hh-stage-bg`, `-glow`, `-rim`,
`-text`, `-muted`, `-accent`, `-glass`, `-glass-active`, `-ink`). Only `@happy-technologies/design-system`'s
`src/ai/ai.css` declares them. The DS `./ai` barrel imports that file, but the bundler resolves `Stage` straight to
`Stage.tsx` and drops the barrel, so the built web-ui CSS never contained them (found in the HAP-1952 reviews,
`../after-s2c/README.md`). `web-ui/src/index.css` now imports `ai.css` next to `theme.css`.

## Screenshots

Same page, same mocked reads (60 CIs, 40 relationships), same headless Chromium, before = `origin/main` build, after =
this branch's build. Light and dark theme (`hh-theme` in `localStorage`).

| File | Shows |
|---|---|
| `60-orbit-webgl-{light,dark}-{before,after}.png` | three.js Orbit (software GL) |
| `61-orbit-svg-fallback-webgl-off-{light,dark}-{before,after}.png` | SVG Orbit (`WebGL` blocked: `--disable-gpu --disable-webgl --disable-3d-apis`) |

Before: no navy gradient (the Stage is the page background), the SVG Orbit has no edge or ring strokes and Infra dots
are black, the Orbit/Graph/List switch is unreadable in light theme. After: navy gradient and glow, strokes and
accent-coloured Infra dots, chips and switch styled.

Capture setup (throwaway, not committed): the built `dist` of each commit served by a Node server that mocks
`/api/v1/auth/*`, `/cis`, `/relationships`, `/analytics/dashboard`, `/cmdb-health/services` and `/itil/incidents`.
Chromium is `@sparticuz/chromium` (headless shell, `--single-process` build) with a private fontconfig. The server drops
every `@font-face` rule from the CSS it serves (this Chromium crashes the renderer on any remote font), identically
for both builds, so text is the fallback face, not Inter/Jost. The token fix does not touch fonts.
