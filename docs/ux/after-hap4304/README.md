# HAP-4304: edit and delete a CI from its own page

Edit and Delete on CI detail now act in place; before, both only navigated to Inventory. A source-owned record offers
neither. The CI list button reads "Manage in Inventory".

## Screenshots

Same mocked reads, same headless Chromium (`/home/coder/.ht-browser/chrome`, 1280x800), before = `origin/main`
(308a9c48) build, after = this branch's build. Light and dark theme (`hh-theme` in `localStorage`).

| File | Shows |
|---|---|
| `10-ci-detail-{light,dark}-{before,after}.png` | CI detail |
| `11-edit-{light,dark}-{before,after}.png` | After clicking Edit (before: the Inventory page) |
| `11-edit-refused-{light,dark}-after.png` | Edit dialog after a 403 save |
| `12-delete-{light,dark}-{before,after}.png` | After clicking Delete (before: the Inventory page) |
| `12-delete-refused-{light,dark}-after.png` | Delete dialog after a 403 delete |
| `13-ci-detail-source-owned-{light,dark}-{before,after}.png` | An `ai-model` CI |
| `14-ci-list-{light,dark}-{before,after}.png` | CI list |

Capture setup (throwaway, not committed): the built `dist` of each commit served by a Node server that mocks
`/api/v1/auth/*`, `/settings`, `/cis`, `/analytics/dashboard` and `/cmdb-health/services`, and answers every write with
a 403; driven by `playwright-core`.

The `ai-model` screenshots also show an unchanged gap, present before and after: the type badge reads "Server" and the
header icon is blank, because the web UI has no label or icon for source-owned classes.
