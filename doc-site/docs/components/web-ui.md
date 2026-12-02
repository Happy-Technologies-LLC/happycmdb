---
title: Web UI
description: React dashboard setup, components, and development guide
---

# Web UI

React dashboard for HappyCMDB platform.

## Getting Started

### Installation & Setup

```bash
# Navigate to web-ui directory
cd /path/to/happycmdb/web-ui

# Install dependencies
npm install

# No API URL to configure: leave VITE_API_BASE_URL and VITE_GRAPHQL_URL unset.
# The UI calls the relative /api/v1 and /graphql, and the dev server proxies both to the
# API on http://localhost:3001, so the session stays same-origin. Cross-origin calls carry
# no credentials, so the browser would never send or store the refresh cookie.

# Start development server
npm run dev

# Open browser
# http://localhost:3000
```

### Available Commands

| Command | Description | When to Use |
|---------|-------------|-------------|
| `npm run dev` | Start dev server | Development |
| `npm run build` | Build for production | Before deployment |
| `npm run preview` | Preview production build | Test build locally |
| `npm run lint` | Run ESLint | Before commit |
| `npm run type-check` | TypeScript check | Before commit |

## Project Structure

```
web-ui/src/
├── components/     # React components (organized by domain)
│   ├── analytics/  # Charts, metrics, reports
│   ├── auth/       # Login, user menu, protected routes
│   ├── ci/         # CI cards, lists, forms, badges
│   ├── common/     # Reusable components (LoadingSpinner, ErrorBoundary, etc.)
│   ├── layout/     # App shell: AppRail, AppTopbar, AccountMenu, SectionNav, MainLayout
│   ├── discovery/  # Provider cards, job monitoring
│   ├── jobs/       # Job lists, queue stats, workers
│   ├── settings/   # Settings pages and forms
│   └── visualization/ # Graphs, topology maps
├── pages/          # Route components (Dashboard, Inventory, etc.)
├── services/       # API clients (REST & GraphQL)
├── hooks/          # Custom React hooks (useCIs, useJobs, etc.)
├── contexts/       # React Context providers (AuthContext, ThemeContext)
├── types/          # TypeScript type definitions
├── styles/         # Theme and global styles
├── utils/          # Helper functions
├── App.tsx         # Root component with routing
└── main.tsx        # Entry point
```

### Key Directories

#### `/components` - UI Components
Organized by domain. Each folder has:
- Component files (`.tsx`)
- `index.ts` barrel export

#### `/pages` - Route Components
Top-level pages mapped to routes:
- `Dashboard.tsx` → `/`
- `Inventory.tsx` → `/inventory`
- `Discovery.tsx` → `/discovery`
- `Jobs.tsx` → `/jobs`
- `Analytics.tsx` → `/analytics`
- `Settings.tsx` → `/settings`
- `Login.tsx` → `/login`

#### `/services` - API Layer
API clients for backend communication:
- `api.ts` - Axios instance with interceptors
- `ci.service.ts` - CI CRUD operations
- `discovery.service.ts` - Discovery operations
- `jobs.service.ts` - Job queue operations
- `analytics.service.ts` - Analytics data
- `auth.service.ts` - Authentication
- `graphql.ts` - Apollo Client instance

#### `/hooks` - Custom Hooks
React hooks for data fetching and business logic:
- `useCIs.ts` - CI data and mutations
- `useDiscovery.ts` - Discovery operations
- `useJobs.ts` - Job queue data
- `useAuth.ts` - Authentication state

## Common Components

### App shell (`components/layout`)
```typescript
// MainLayout is the single layout route: ProtectedRoute > MainLayout > screen
import MainLayout from '@/components/layout/MainLayout';
```
**Features**: DS icon rail (`AppRail`, items and section tabs from `navigation.ts`), topbar with greeting, CI search and account menu (`AppTopbar`, `AccountMenu`: name and role, the signed-in `email`, Profile, Settings, theme, Sign out), per-section tab strip (`SectionNav`). Each rail item opens its section's first screen; the section's other screens are tabs. A plain left click routes in place; a Ctrl, Cmd, Shift or Alt click, or a non-primary button, is left to the browser so a rail item opens in a new tab (`isPlainLeftClick` in `AppRail.tsx`). Add a route by adding it to `navigation.ts` (the rail, the tabs and the active-state test read that one table).

### Theme (`contexts/ThemeContext.tsx`)
```typescript
import { useTheme } from '@/contexts/ThemeContext';

const { theme, setTheme } = useTheme(); // 'light' | 'dark'
```
**Behaviour**: light and dark on the design-system tokens. First load follows `prefers-color-scheme`; once the user picks a theme (account menu) the choice is stored in `localStorage` key `hh-theme` and wins over the OS setting.

### Role gating and 403 (`lib/permissions.ts`, `lib/forbidden.ts`)
```typescript
import { RequirePermission } from '@/components/common/RequirePermission';
import { usePermission } from '@/hooks/usePermission';

<RequirePermission permission="write"><Button>Create</Button></RequirePermission>
const canWrite = usePermission('write');
```
**Behaviour**: `lib/permissions.ts` copies the server's `ROLE_PERMISSIONS` (`admin`: read, write, discover, admin; `operator`: read, write, discover; `viewer`: read; `agent`: discover, write). Controls whose route needs `write` or `admin` are hidden from roles without it; an unknown role or no user sees none. This is display only: the server still decides, and its 403 reason (`_message`, else `message`) is shown verbatim, as a banner above the page for a refused primary read and as a toast for a refused write (`ForbiddenHost`). A request marked `sideRead` (`AxiosRequestConfig`, declared in `lib/forbidden.ts`) shows nothing in `ForbiddenHost`: `discoveryService.getJobs` sets it, because `GET /jobs/discovery` needs platform administrator (`jobs.routes.ts`) while the Discovery page does not. Checks the API does not expose (platform administrator, organization) are not modelled, so those controls stay visible and the server's refusal is shown. An unknown address renders `NotFound` inside the shell.

### LoadingSpinner
```typescript
import LoadingSpinner from '@components/common/LoadingSpinner';

<LoadingSpinner />
```
**Variants**: Full page, inline

### DataTable
```typescript
import DataTable from '@components/common/DataTable';
import { GridColDef } from '@mui/x-data-grid';

const columns: GridColDef[] = [
  { field: 'id', headerName: 'ID', width: 100 },
  { field: 'name', headerName: 'Name', width: 200 },
  { field: 'status', headerName: 'Status', width: 150 },
];

<DataTable
  rows={data}
  columns={columns}
  loading={isLoading}
  onRowClick={(row) => console.log(row)}
  pageSize={25}
/>
```

## CI Components

### CICard
```typescript
import { CICard } from '@components/ci';

<CICard
  ci={{
    id: 'ci-1',
    name: 'web-server-01',
    type: 'server',
    status: 'active',
    environment: 'production',
  }}
  onClick={(ci) => navigate(`/inventory/${ci.id}`)}
/>
```

### Status & Type Badges
```typescript
import { CIStatusBadge, CITypeBadge } from '@components/ci';

<CIStatusBadge status="active" />
<CITypeBadge type="server" />
```

## Visualization Components

### DependencyGraph
```typescript
import { DependencyGraph } from '@components/visualization';

<Box sx={{ height: 600 }}>
  <DependencyGraph
    ciId="ci-12345"
    depth={2}
    direction="both"
  />
</Box>
```
**Note**: Container must have explicit height

### Estate hub (Dashboard, `/`)

`TopologyMap` and `ServiceMap` are retired (HAP-1252 S2). The old `/topology` address redirects to `/?view=graph`. The
Dashboard now opens on the estate hub, `web-ui/src/components/estate/EstateHub.tsx`:

| Part | Component | Data |
| --- | --- | --- |
| Incident ribbon | `IncidentRibbon` | `GET /api/v1/itil/incidents` (one request per open status, read as a side read) |
| Stage: Orbit | `OrbitStage` (three.js canvas, lazy chunk; `OrbitMap` SVG while it loads and when WebGL is unavailable) | `GET /api/v1/cis` (first 150 by name) plus the endpoints of `GET /api/v1/relationships` |
| Stage: Graph | `GraphMap` (Cytoscape) | the same sample |
| Stage: List | DS `DataTable` | the same CI records, filtered by category |
| KPI stack | `EstateKpis` | `total_cis`, `by_status.active` and `health_score` of `GET /api/v1/analytics/dashboard` |

The Orbit canvas keeps keyboard access: a transparent per-dot button layer over it (Tab, then Enter or Space opens the
CI), the same as the SVG fallback's dots. It renders on demand and has no animation loop.

The Stage's `--hh-stage-*` tokens (navy gradient, Orbit and Graph strokes) come from the design system's `ai.css`.
`web-ui/src/index.css` imports it by path (it is not in the package `exports` map): the DS `./ai` barrel imports it,
but the bundler resolves `Stage` directly and drops the barrel, so without that import the built CSS has none of them.
`web-ui/scripts/stage-tokens.node-test.mjs` (`npm run test:scripts --workspace=web-ui`) builds the app and fails when
any `--hh-stage-*` token of the installed DS is missing from the emitted CSS.

The view is the `?view=orbit|graph|list` search parameter. The Stage draws a capped sample and labels it
("Showing N of M CIs"); the category counts on the chips are the full-estate `by_type` counts.

Config drift, coverage, live changes and top services render a "Not available yet" state instead of a number, and so
does Health while its `health_score` is `null`. Of the figures the server returns for the Health, drift, coverage,
change and service cards (below), the hub reads only `health_score` of the dashboard response (the KPI stack also
reads `total_cis` and `by_status.active`, the chips `by_type`): it does not read `ci_health`, `open_drift_count`,
`configuration_coverage`,
`kpi_history` / `kpi_delta`, the tenant-wide change feed or per-service availability yet. The dashboard's `health_score`
is the percentage of CIs without an open incident (BW1/BW4, definition in `services/ci-health.ts`; `ci_health` carries
the counts) and is `null` (unavailable) when that signal does not exist (the incident tables are absent, more than 5000
CIs have an open incident, the organization has no CIs, or the incident read failed or timed out);
the Health card shows "Not available yet" for `null` and a percentage only for a
number, never `0%` as a placeholder. `GET /analytics/dashboard` now also carries `open_drift_count` (BW5) and
`configuration_coverage` (BW6, `{with_owner_and_source, total, ratio}`; definitions in the OpenAPI schema), each `null`
and listed in `unavailable` when it cannot be computed; the drift and coverage cards do not read them yet. Do not wire a
number to a card until its endpoint exists.

The backends for the incident ribbon figures, live changes and top services now exist (HAP-1926, BW8 to BW10); the UI
does not read them yet. `GET /itil/metrics/open-incidents` returns the open incidents with the affected service and
`users_affected` / `revenue_per_hour`, taken from the figures recorded on the affected CI's mapped service
(`metadata.user_count`, `metadata.revenue_impact.annual_revenue_supported / 8760`), `null` and listed in `unavailable`
when none is recorded. A new incident stores the rate under `business_impact.revenue_per_hour`; the ribbon reads only that
key (or derives it live), never `estimated_revenue_impact`, which is a total for the ITIL priority service, GraphQL, the BI
views and this UI. `GET /analytics/recent-changes?window=1h|24h` is the tenant-wide change feed (poll, no push).
`GET /business-services/availability` is incident-derived (P1/P2 downtime on the service's mapped CIs over 24 h), not a
probe: 100 means "no P1/P2 incident recorded", and a service with no mapped CI is `null`. A resolved or closed incident
with neither `resolved_at` nor `closed_at` ends at its `updated_at`. The rules are in
`services/incident-business-impact.ts`, `recent-changes.service.ts` and `service-availability.service.ts`.

These incident-derived reads are bounded by a PostgreSQL `statement_timeout`, not by the analytics concurrency limiter (the
hub requests several feeds at once for one user). The ribbon and availability run in one transaction under
`ESTATE_FEED_TIMEOUT_MS` (default 5000 ms) and answer `503 {"success": false, "error": "Analytics resource limit exceeded"}`
when a statement times out, never a partial figure. CI `health` on `GET /cis` and `GET /cis/{id}` runs under
`CI_HEALTH_TIMEOUT_MS` (default 3000 ms); a timeout answers `health: null` for the CIs and does not fail the CI read.
Either knob must be a positive integer of at most 2147483647, else the default applies. Where `itil_incidents` has no
`organization_id` (or does not exist), availability lists every service with three `null` figures and all three names in
`unavailable`. Known limits: an incident carries no CI incarnation, so an open incident follows the CI id and marks a CI
deleted and re-created under the same id (same organization) `critical` or `degraded` until it is resolved; a service whose
only mapped CIs were deleted still reads 100 % in availability (`has_mapped_cis` counts mappings, not live CIs); and the
ribbon's `affected_service` is the live primary service while its figures may come from the figures stored at creation.

Every surface has loading, error and 403 states (`SurfaceState.tsx`). Reads that must not refuse the page (incidents,
relationships) are sent with `sideRead: true`, so a 403 shows on that surface only. "Run discovery" is gated with
`RequirePermission permission="write"`.

## Analytics Components

### MetricCard
```typescript
import { MetricCard } from '@components/analytics';

<MetricCard
  title="Total CIs"
  value={1234}
  change={+12}
  icon={<DevicesIcon />}
  color="primary"
/>
```

### TypeDistribution
```typescript
import { TypeDistribution } from '@components/analytics';

<TypeDistribution data={distributionData} />
```

## React Query Hooks

### useCIs
```typescript
import { useCIs, useCI, useCreateCI, useUpdateCI, useDeleteCI } from '@hooks/useCIs';

// Get all CIs
const { data, isLoading, error } = useCIs({ status: 'active' });

// Get single CI
const { data: ci } = useCI('ci-12345');

// Create CI
const createCI = useCreateCI();
createCI.mutate({
  name: 'new-ci',
  type: 'server',
  status: 'active',
});

// Update CI
const updateCI = useUpdateCI();
updateCI.mutate({
  id: 'ci-12345',
  data: { status: 'maintenance' },
});

// Delete CI
const deleteCI = useDeleteCI();
deleteCI.mutate('ci-12345');
```

### useDiscovery
```typescript
import {
  useDiscoveryJobs,
  useTriggerDiscovery,
  useDiscoverySchedules,
} from '@hooks/useDiscovery';

// Get jobs
const { data: jobs } = useDiscoveryJobs({ status: 'completed' });

// Trigger discovery
const triggerDiscovery = useTriggerDiscovery();
triggerDiscovery.mutate({
  provider: 'aws',
  scope: 'incremental',
});

// Get schedules
const { data: schedules } = useDiscoverySchedules();
```

### useAuth
```typescript
import { useAuth } from '@hooks/useAuth';

function MyComponent() {
  const { user, isAuthenticated, login, logout } = useAuth();

  const handleLogin = async () => {
    await login('admin@example.com', 'password123');
  };

  const handleLogout = () => {
    logout();
  };

  return (
    <div>
      {isAuthenticated ? (
        <div>
          <p>Welcome, {user.name}!</p>
          <button onClick={handleLogout}>Logout</button>
        </div>
      ) : (
        <button onClick={handleLogin}>Login</button>
      )}
    </div>
  );
}
```

## Styling Guidelines

### Using sx Prop (Recommended)

```typescript
<Box
  sx={{
    p: 3,                          // padding: 24px (3 * 8px)
    m: 2,                          // margin: 16px (2 * 8px)
    bgcolor: 'primary.main',       // background color from theme
    color: 'primary.contrastText', // text color
    borderRadius: 2,               // border-radius: 16px
    boxShadow: 3,                  // box-shadow from theme
    '&:hover': {
      boxShadow: 5,
      transform: 'scale(1.02)',
    },
  }}
>
  Content
</Box>
```

### Responsive Styling

```typescript
<Box
  sx={{
    display: 'flex',
    flexDirection: {
      xs: 'column',   // Mobile: stack vertically
      md: 'row',      // Desktop: horizontal layout
    },
    gap: { xs: 2, md: 3 },
    p: { xs: 2, sm: 3, md: 4 },
  }}
>
  <Box sx={{ flex: 1 }}>Left</Box>
  <Box sx={{ flex: 1 }}>Right</Box>
</Box>
```

### Common Spacing Values

```typescript
// Material-UI spacing: 1 unit = 8px
sx={{ p: 1 }}   // padding: 8px
sx={{ p: 2 }}   // padding: 16px
sx={{ p: 3 }}   // padding: 24px
sx={{ p: 4 }}   // padding: 32px

sx={{ mt: 2 }}  // margin-top: 16px
sx={{ mb: 3 }}  // margin-bottom: 24px
sx={{ mx: 2 }}  // margin-left & right: 16px
sx={{ my: 3 }}  // margin-top & bottom: 24px
```

### Color Palette

```typescript
// Primary colors
sx={{ bgcolor: 'primary.main' }}       // #1976d2
sx={{ bgcolor: 'primary.light' }}      // #42a5f5
sx={{ bgcolor: 'primary.dark' }}       // #1565c0

// Status colors
sx={{ bgcolor: 'success.main' }}       // #2e7d32 (green)
sx={{ bgcolor: 'warning.main' }}       // #ed6c02 (orange)
sx={{ bgcolor: 'error.main' }}         // #d32f2f (red)
sx({ bgcolor: 'info.main' }}          // #0288d1 (blue)

// Background colors
sx={{ bgcolor: 'background.default' }} // #f5f5f5
sx={{ bgcolor: 'background.paper' }}   // #ffffff

// Text colors
sx={{ color: 'text.primary' }}         // rgba(0, 0, 0, 0.87)
sx={{ color: 'text.secondary' }}       // rgba(0, 0, 0, 0.6)
```

## Code Patterns

### Loading State Pattern

```typescript
function MyComponent() {
  const { data, isLoading, error } = useCIs();

  if (isLoading) {
    return <LoadingSpinner />;
  }

  if (error) {
    return (
      <Box sx={{ p: 3 }}>
        <Typography color="error">Error: {error.message}</Typography>
      </Box>
    );
  }

  return <div>{/* Render data */}</div>;
}
```

### Modal Pattern

```typescript
function MyComponent() {
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button onClick={() => setOpen(true)}>Open Modal</Button>

      <Dialog open={open} onClose={() => setOpen(false)} maxWidth="md" fullWidth>
        <DialogTitle>Modal Title</DialogTitle>
        <DialogContent>
          <Typography>Modal content here</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setOpen(false)}>Cancel</Button>
          <Button variant="contained" onClick={() => setOpen(false)}>
            Confirm
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}
```

### Error Handling Pattern

```typescript
function MyComponent() {
  const createCI = useCreateCI();

  const handleSubmit = async (data: CreateCIInput) => {
    try {
      await createCI.mutateAsync(data);
      toast.success('CI created successfully');
    } catch (error) {
      toast.error(`Failed to create CI: ${error.message}`);
    }
  };

  return <CIForm onSubmit={handleSubmit} />;
}
```

## Common Pitfalls

### 1. Forgetting Container Height for Graphs

❌ **Wrong**:
```typescript
<DependencyGraph ciId="ci-123" />
```

✅ **Correct**:
```typescript
<Box sx={{ height: 600 }}>
  <DependencyGraph ciId="ci-123" />
</Box>
```

### 2. Not Invalidating Queries After Mutation

❌ **Wrong**:
```typescript
const createCI = useMutation({
  mutationFn: ciService.createCI,
  // Missing onSuccess!
});
```

✅ **Correct**:
```typescript
const createCI = useMutation({
  mutationFn: ciService.createCI,
  onSuccess: () => {
    queryClient.invalidateQueries({ queryKey: ['cis'] });
  },
});
```

### 3. Using Absolute Paths Instead of Aliases

❌ **Wrong**:
```typescript
import { useCIs } from '../../../hooks/useCIs';
```

✅ **Correct**:
```typescript
import { useCIs } from '@hooks/useCIs';
```

### 4. Not Handling Loading and Error States

❌ **Wrong**:
```typescript
function MyComponent() {
  const { data } = useCIs();
  return <DataTable rows={data.cis} />; // data might be undefined!
}
```

✅ **Correct**:
```typescript
function MyComponent() {
  const { data, isLoading, error } = useCIs();

  if (isLoading) return <LoadingSpinner />;
  if (error) return <ErrorMessage error={error} />;
  if (!data) return null;

  return <DataTable rows={data.cis} />;
}
```

## Useful Snippets

### Debounced Search

```typescript
import { useState, useEffect } from 'react';

function useDebounce<T>(value: T, delay: number): T {
  const [debouncedValue, setDebouncedValue] = useState<T>(value);

  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedValue(value);
    }, delay);

    return () => {
      clearTimeout(handler);
    };
  }, [value, delay]);

  return debouncedValue;
}

// Usage
function SearchComponent() {
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedQuery = useDebounce(searchQuery, 300);

  const { data } = useCIs({ search: debouncedQuery });

  return (
    <TextField
      value={searchQuery}
      onChange={(e) => setSearchQuery(e.target.value)}
      placeholder="Search..."
    />
  );
}
```

### Copy to Clipboard

```typescript
const copyToClipboard = async (text: string) => {
  try {
    await navigator.clipboard.writeText(text);
    toast.success('Copied to clipboard');
  } catch (error) {
    toast.error('Failed to copy');
  }
};

// Usage
<Button onClick={() => copyToClipboard(ci.id)}>
  Copy ID
</Button>
```

### Export to CSV

```typescript
const exportToCSV = (data: any[], filename: string) => {
  const headers = Object.keys(data[0]).join(',');
  const rows = data.map((row) =>
    Object.values(row)
      .map((val) => `"${val}"`)
      .join(',')
  );
  const csv = [headers, ...rows].join('\n');

  const blob = new Blob([csv], { type: 'text/csv' });
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  window.URL.revokeObjectURL(url);
};

// Usage
<Button onClick={() => exportToCSV(cis, 'cis.csv')}>
  Export to CSV
</Button>
```

## See Also

- [Authentication Guide](/components/authentication)
- [Getting Started](/getting-started/quick-start)
- [Development Guide](/development/overview)
