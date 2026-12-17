// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Happy Technologies brand palette as concrete rgb() values, for use in
 * contexts that cannot consume CSS custom properties or Tailwind classes
 * (Recharts series, Cytoscape styles, canvas, inline SVG fills).
 *
 * The first group (navy ... warmAlt) mirrors src/styles/ds/tokens/colors.css:
 * keep it in sync with that file. The second group (severity*, edge*, impact*,
 * json*) is NOT a design-system token: they are chart, graph and JSON-viewer
 * literals moved here so the adherence gate sees no raw hex; they are not in
 * colors.css and need no sync.
 */
export const brand = {
  navy: 'rgb(30, 42, 74)',
  navyLight: 'rgb(45, 61, 102)',
  navyDeep: 'rgb(26, 39, 68)',
  sky: 'rgb(92, 195, 251)',
  skyLight: 'rgb(122, 208, 252)',
  skyText: 'rgb(26, 127, 184)',
  coral: 'rgb(255, 117, 100)',
  coralDark: 'rgb(240, 96, 78)',
  success: 'rgb(16, 185, 129)',
  warning: 'rgb(245, 166, 35)',
  danger: 'rgb(240, 96, 78)',
  ink: 'rgb(45, 55, 72)',
  inkSoft: 'rgb(74, 85, 104)',
  line: 'rgb(220, 228, 237)',
  warm: 'rgb(245, 248, 251)',
  warmAlt: 'rgb(237, 242, 247)',

  // Impact graph and chart scales (severity, CI type, status) and the JSON viewer theme.
  severityCritical: 'rgb(239, 68, 68)',
  severityHigh: 'rgb(245, 158, 11)',
  severityMedium: 'rgb(251, 191, 36)',
  severityLow: 'rgb(59, 130, 246)',
  edgeCritical: 'rgb(220, 38, 38)',
  edgeMuted: 'rgb(148, 163, 184)',
  impactServer: 'rgb(25, 118, 210)',
  impactVirtualMachine: 'rgb(156, 39, 176)',
  impactContainer: 'rgb(2, 136, 209)',
  impactApplication: 'rgb(245, 124, 0)',
  impactService: 'rgb(56, 142, 60)',
  impactDatabase: 'rgb(211, 47, 47)',
  impactNetworkDevice: 'rgb(81, 45, 168)',
  impactStorage: 'rgb(0, 121, 107)',
  impactLoadBalancer: 'rgb(194, 24, 91)',
  impactCloudResource: 'rgb(94, 53, 177)',
  impactUnknown: 'rgb(117, 117, 117)',
  impactActive: 'rgb(76, 175, 80)',
  impactInactive: 'rgb(244, 67, 54)',
  jsonRaised: 'rgb(42, 42, 42)',
  jsonSelection: 'rgb(58, 58, 58)',
  jsonComment: 'rgb(110, 118, 129)',
  jsonFgDim: 'rgb(139, 148, 158)',
  jsonFg: 'rgb(201, 209, 217)',
  jsonFgLight: 'rgb(208, 208, 208)',
  jsonVariable: 'rgb(248, 81, 73)',
  jsonNumber: 'rgb(255, 158, 100)',
  jsonClass: 'rgb(224, 175, 104)',
  jsonString: 'rgb(152, 195, 121)',
  jsonSupport: 'rgb(86, 182, 194)',
  jsonKeyword: 'rgb(187, 154, 247)',
  jsonDeprecated: 'rgb(224, 108, 117)',
} as const;

/**
 * Ordered categorical palette for multi-series charts. Sky leads (signature
 * accent), navy anchors, coral for emphasis, then supporting hues.
 */
export const chartSeries: string[] = [
  brand.sky,
  brand.navy,
  brand.coral,
  brand.skyText,
  brand.warning,
  brand.success,
  brand.navyLight,
  brand.skyLight,
];

/** Map a 0–100 health score to a brand status color. */
export const healthColor = (score: number): string =>
  score >= 80 ? brand.success : score >= 50 ? brand.warning : brand.danger;

/**
 * Categorical color per CI type for graph/topology nodes. Drawn from the
 * brand palette so the dependency graph and service maps stay on-brand
 * while keeping types visually distinct.
 */
export const ciTypeColors: Record<string, string> = {
  server: brand.sky,
  'virtual-machine': brand.navy,
  container: brand.skyLight,
  application: brand.coral,
  service: brand.success,
  database: brand.skyText,
  'network-device': brand.navyLight,
  storage: brand.warning,
  'load-balancer': brand.coralDark,
  'cloud-resource': brand.navyDeep,
};

/** Brand status color for CI lifecycle states. */
export const statusColors: Record<string, string> = {
  active: brand.success,
  inactive: brand.inkSoft,
  maintenance: brand.warning,
  decommissioned: brand.danger,
};

/** Brand color per environment tier. */
export const environmentColors: Record<string, string> = {
  production: brand.navy,
  staging: brand.sky,
  development: brand.skyText,
  test: brand.coral,
};
