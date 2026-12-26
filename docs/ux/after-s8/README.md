# web-ui screens moved to the design system, light and dark, before and after

Screenshots only; no product code changed with them.

| | Commit |
|---|---|
| After | `788b0917` (`main`) |
| Before | `14aebd9d` (2026-11-19, the last commit before the per-screen moves began with #391) |

## Index

| Screen | Route | After (this directory) | Before |
|---|---|---|---|
| Discovery | `/discovery` | `04-discovery-{light,dark}.png` | `before-04-discovery-{light,dark}.png` |
| Agents | `/agents` | `05-agents-{light,dark}.png` | `before-05-agents-{light,dark}.png` |
| Credentials | `/credentials` | `06-credentials-{light,dark}.png` | `before-06-credentials-{light,dark}.png` |
| Credential sets | `/credential-sets` | `07-credential-sets-{light,dark}.png` | `before-07-credential-sets-{light,dark}.png` |
| Jobs | `/jobs` | `09-jobs-{light,dark}.png` | `before-09-jobs-{light,dark}.png` |
| Analytics | `/analytics` | `10-analytics-{light,dark}.png` | `before-10-analytics-{light,dark}.png` |
| Connectors | `/connectors` | `11-connectors-{light,dark}.png` | `before-11-connectors-{light,dark}.png` |
| Health | `/cmdb-health` | `13-cmdb-health-{light,dark}.png` | `before-13-cmdb-health-{light,dark}.png` |
| Anomalies | `/anomalies` | `14-anomalies-{light,dark}.png` | `before-14-anomalies-{light,dark}.png` |
| AI patterns, overview | `/ai/patterns` | `15-ai-patterns-overview-{light,dark}.png` | `before-15-ai-patterns-overview-{light,dark}.png` |
| AI patterns, library | `/ai/patterns` | `15-ai-patterns-library-{light,dark}.png` | `before-15-ai-patterns-library-{light,dark}.png` |
| Settings | `/settings` | `23-settings-{light,dark}.png` | [`../after-s1/23-settings-light.png`](../after-s1/23-settings-light.png), [`-dark`](../after-s1/23-settings-dark.png) |

## Capture method

- `vite build` of `web-ui` at each commit, served by `vite preview`.
- Every `/api/v1/**` request is answered in the browser with invented data (`demo.example` hosts, documentation IP ranges, a fake unsigned token). No server, staging or customer data, no secrets.
- Chrome, 1440 px wide, at the full document height. Clock fixed at 2026-11-19 15:00 `America/Chicago`. Theme follows the emulated color scheme.
- Compressed to palette PNG.

## Defects seen in the after screenshots

Listed, not fixed. The fixtures are invented, so only defects that come from the UI are listed.

| # | Screen | Defect | Source |
|---|---|---|---|
| 1 | Discovery | Recent Jobs shows `0` CIs Discovered for every job, including a completed one whose answer reports 412. | `services/discovery.service.ts:202` sets `discoveredCIs: 0` |
| 2 | Jobs, Monitor tab | Two "Queue" selects. The header one does not drive the Monitor table, which keeps its own. | `pages/Jobs.tsx:201` renders `JobMonitor` without the queue |
| 3 | Analytics, dark | The `virtual-machine` slice and its label are navy on navy and unreadable. | `lib/brandColors.ts:94` |
| 4 | Analytics, dark | Chart axis labels are very low contrast; the dashed grid is brighter than they are. | chart components |
| 5 | AI patterns overview, dark | The "Draft 25%" pie label is low contrast. | chart color |
| 6 | Analytics | Active CIs and Health Score show the share itself with an up arrow (93.4%, 94.0%), which reads as a change. | `components/analytics/InventoryStats.tsx` |
| 7 | Analytics | "Critical Relationships per CI" reads `0.0` with 37 critical relationships (rounded to one decimal). | Quick Stats |
| 8 | Jobs | A job name is cut to `discover-lambda-us-west...` at 1440 px. | Job Name column |
| 9 | Anomalies | "High" is amber in the summary card and red on the list badge. | severity colors |
| 10 | Connectors | The connector type reads "Servicenow". | Deployed Connectors cards |
| 11 | Credential sets | The eyebrow reads "Credentials"; the sibling screens read "Discovery · …". | page header |

Defects 1 and 2 also show in the before screenshots. Before only: the Analytics type legend reads `NaN%`; it is correct after.
