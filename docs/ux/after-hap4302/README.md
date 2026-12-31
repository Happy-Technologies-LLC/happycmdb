# HAP-4302: connector configuration detail and resource picker

`/connectors/:id` opens a connector's configuration again. A definition row (name or Edit) and a dashboard card open
it. The Resources tab picks the resources to sync and saves them; a role without `write` sees the enabled list.

## Screenshots

Same mocked reads (three configurations; `cfg-1` with four resources, two enabled) and the same headless Chromium,
before = `origin/main` build (`308a9c48`), after = this branch's build. Light and dark theme (`hh-theme` in
`localStorage`), 1440 px wide.

| File | Shows |
|---|---|
| `connectors-{light,dark}-{before,after}.png` | `/connectors`, dashboard tab |
| `connectors-definitions-{light,dark}-{before,after}.png` | `/connectors?tab=definitions`: the name is a link after |
| `detail-overview-{light,dark}-{before,after}.png` | `/connectors/cfg-1`: "Page not found" before, Overview after |
| `detail-resources-{light,dark}-after.png` | Resources tab with `write`: picker and Save (disabled while unchanged) |
| `detail-resources-viewer-{light,dark}-after.png` | Resources tab as a viewer: enabled resources, no control |

The Resources tab has no "before": `/connectors/cfg-1` had no route.

Capture setup (throwaway, not committed): the built `dist` of each commit served by a Node server that mocks
`/api/v1/auth/*`, `/connector-configs` (list, run history, resources), `/connectors/installed`, `/cmdb-health/services`
and the `ConnectorConfiguration` GraphQL query. The server drops the text `@font-face` rules from the CSS it serves,
as in `../after-hap3268/README.md`, identically for both builds, so text is the fallback face, not Inter/Jost. It keeps
the Phosphor rules so icons render.
