# HAP-4305: dashboard Export PDF and Export Excel controls removed

The Executive, CIO, FinOps and Business Service dashboards offered "Export PDF" and "Export Excel". Both downloaded a
`.json` file of the filters only, so the controls were removed.

## Screenshots

Page header of each changed dashboard, same mocked reads and the same headless Chromium, before = `origin/main` build
(`4d3debc3`), after = this branch's build. Light and dark theme (`hh-theme` in `localStorage`), 1440 px wide.

| File | Shows |
|---|---|
| `executive-header-{light,dark}-{before,after}.png` | `/dashboards/executive` |
| `cio-header-{light,dark}-{before,after}.png` | `/dashboards/cio` |
| `finops-header-{light,dark}-{before,after}.png` | `/dashboards/finops` |
| `business-service-header-{light,dark}-{before,after}.png` | `/dashboards/business-service` |

Capture setup (throwaway, not committed): the built `dist` of each commit served by a Node server that mocks
`/api/v1/auth/*` and `/api/v1/dashboards/*` (other reads answer 404), driven by `playwright-core` with the lane
container's headless Chromium.
