// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { Request, Response } from 'express';
import { getPostgresClient, getNeo4jClient } from '@cmdb/database';
import { logger, ciIncarnationId, CIAnalyticsLimitError } from '@cmdb/common';
import { requestOrganizationId } from '../../middleware/auth.middleware';
import { executeBoundedAnalysis } from '../../middleware/analysis-admission';
import { AnalyticsService, DependencyDepthLimitError } from '../../services/analytics.service';
import {
  parseTopologyOptions, readTopologySummary, TopologyGroupLimitError,
} from '../../services/topology-summary.service';
import {
  assertNoCIGap, CIGapError, CI_GAP_RESPONSE, CIListUnavailableError, CI_LIST_UNAVAILABLE_RESPONSE, readCIList, readSingleCI,
} from '../../read-admission';
import { criticalTiersParam } from '../../services/critical-ci';
import { readEstateKpis, readEstateKpiHistory, recordEstateKpiSnapshot } from '../../services/estate-kpi.service';
import { parseRecentChangesOptions, readRecentChanges } from '../../services/recent-changes.service';

/** readCIList's 10 s budget plus its snapshot and recheck round trips. */
const TOPOLOGY_DEADLINE_MS = 12_000;
class TopologyDeadlineError extends Error {}

/** Same classification as dashboard.controller and traversal-failure: a Neo4j statement timeout or its termination. */
function neo4jStatementTimedOut(error: unknown): boolean {
  if (error instanceof TopologyDeadlineError) return true;
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && (code.includes('TransactionTimedOut') || code.includes('Transaction.Terminated'));
}

export class AnalyticsController {
  private postgresClient = getPostgresClient();
  private neo4jClient = getNeo4jClient();

  /**
   * Get CI count by type
   * GET /analytics/ci-counts
   */
  async getCICountsByType(req: Request, res: Response): Promise<void> {
    try {
      const result = await this.postgresClient.query(`
        SELECT
          ci_type,
          COUNT(*) as count
        FROM cmdb.dim_ci
        WHERE is_current = true AND organization_id = $1
        GROUP BY ci_type
        ORDER BY count DESC
      `, [requestOrganizationId(req)]);

      res.json({
        success: true,
        data: result.rows,
      });
    } catch (error) {
      logger.error('Error getting CI counts by type', error);
      res.status(500).json({
        success: false,
        error: 'Failed to retrieve CI counts',
        message: 'Internal error',
      });
    }
  }

  /**
   * Get CI count by status
   * GET /analytics/ci-status
   */
  async getCICountsByStatus(req: Request, res: Response): Promise<void> {
    try {
      const result = await this.postgresClient.query(`
        SELECT
          ci_status as status,
          COUNT(*) as count
        FROM cmdb.dim_ci
        WHERE is_current = true AND organization_id = $1
        GROUP BY ci_status
        ORDER BY count DESC
      `, [requestOrganizationId(req)]);

      res.json({
        success: true,
        data: result.rows,
      });
    } catch (error) {
      logger.error('Error getting CI counts by status', error);
      res.status(500).json({
        success: false,
        error: 'Failed to retrieve CI status counts',
        message: 'Internal error',
      });
    }
  }

  /**
   * Get CI count by environment
   * GET /analytics/ci-environments
   */
  async getCICountsByEnvironment(req: Request, res: Response): Promise<void> {
    try {
      const result = await this.postgresClient.query(`
        SELECT
          environment,
          COUNT(*) as count
        FROM cmdb.dim_ci
        WHERE is_current = true AND environment IS NOT NULL AND organization_id = $1
        GROUP BY environment
        ORDER BY count DESC
      `, [requestOrganizationId(req)]);

      res.json({
        success: true,
        data: result.rows,
      });
    } catch (error) {
      logger.error('Error getting CI counts by environment', error);
      res.status(500).json({
        success: false,
        error: 'Failed to retrieve CI environment counts',
        message: 'Internal error',
      });
    }
  }

  /**
   * Get relationship count by type
   * GET /analytics/relationship-counts
   */
  async getRelationshipCounts(req: Request, res: Response): Promise<void> {
    try {
      const result = await this.postgresClient.query(`
        SELECT r.relationship_type, COUNT(*) as count
        FROM cmdb.fact_ci_relationships r
        JOIN cmdb.dim_ci sc ON sc.ci_key = r.from_ci_key
        JOIN cmdb.dim_ci tc ON tc.ci_key = r.to_ci_key
        WHERE sc.is_current AND tc.is_current
          AND sc.organization_id = $1 AND tc.organization_id = $1
        GROUP BY r.relationship_type
        ORDER BY count DESC
      `, [requestOrganizationId(req)]);

      res.json({
        success: true,
        data: result.rows,
      });
    } catch (error) {
      logger.error('Error getting relationship counts', error);
      res.status(500).json({
        success: false,
        error: 'Failed to retrieve relationship counts',
        message: 'Internal error',
      });
    }
  }

  /**
   * Get discovery statistics
   * GET /analytics/discovery-stats
   */
  async getDiscoveryStats(req: Request, res: Response): Promise<void> {
    try {
      const { start_date, end_date } = req.query;

      let dateFilter = '';
      const params: unknown[] = [requestOrganizationId(req)];

      if (start_date) {
        params.push(start_date);
        dateFilter += ` AND f.discovered_at >= $${params.length}`;
      }

      if (end_date) {
        params.push(end_date);
        dateFilter += ` AND f.discovered_at <= $${params.length}`;
      }

      const result = await this.postgresClient.query(
        `
        SELECT
          COUNT(DISTINCT f.ci_key) as total_cis,
          COUNT(DISTINCT c.ci_type) as unique_types,
          MIN(f.discovered_at) as first_discovery,
          MAX(f.discovered_at) as last_discovery
        FROM cmdb.fact_discovery f
        INNER JOIN cmdb.dim_ci c ON f.ci_key = c.ci_key
        WHERE c.is_current = true AND c.organization_id = $1 ${dateFilter}
        `,
        params
      );

      const providerStats = await this.postgresClient.query(
        `
        SELECT
          f.discovery_provider,
          COUNT(*) as count
        FROM cmdb.fact_discovery f
        INNER JOIN cmdb.dim_ci c ON f.ci_key = c.ci_key
        WHERE c.is_current = true AND c.organization_id = $1 AND f.discovery_provider IS NOT NULL ${dateFilter}
        GROUP BY f.discovery_provider
        ORDER BY count DESC
        `,
        params
      );

      res.json({
        success: true,
        data: {
          summary: result.rows[0],
          by_provider: providerStats.rows,
        },
        filters: {
          start_date,
          end_date,
        },
      });
    } catch (error) {
      logger.error('Error getting discovery stats', error);
      res.status(500).json({
        success: false,
        error: 'Failed to retrieve discovery statistics',
        message: 'Internal error',
      });
    }
  }

  /**
   * Get CI discovery timeline
   * GET /analytics/discovery-timeline
   */
  async getDiscoveryTimeline(req: Request, res: Response): Promise<void> {
    try {
      const { interval = 'day', limit = 30 } = req.query;

      // Validate interval
      const validIntervals = ['hour', 'day', 'week', 'month'];
      if (!validIntervals.includes(interval as string)) {
        res.status(400).json({
          success: false,
          error: 'Bad Request',
          message: `Invalid interval. Must be one of: ${validIntervals.join(', ')}`,
        });
        return;
      }

      const limitNum = Math.min(parseInt(String(limit)), 365);

      const organizationId = requestOrganizationId(req);
      const result = await this.postgresClient.query(
        `
        SELECT
          date_trunc($1, f.discovered_at) as period,
          COUNT(*) as count,
          COUNT(DISTINCT c.ci_type) as unique_types
        FROM cmdb.fact_discovery f
        INNER JOIN cmdb.dim_ci c ON f.ci_key = c.ci_key
        WHERE c.is_current = true AND c.organization_id = $3
        GROUP BY period
        ORDER BY period DESC
        LIMIT $2
        `,
        [interval, limitNum, organizationId]
      );

      res.json({
        success: true,
        data: result.rows,
        interval,
      });
    } catch (error) {
      logger.error('Error getting discovery timeline', error);
      res.status(500).json({
        success: false,
        error: 'Failed to retrieve discovery timeline',
        message: 'Internal error',
      });
    }
  }

  /**
   * Get top CIs by relationship count
   * GET /analytics/top-connected
   */
  async getTopConnectedCIs(req: Request, res: Response): Promise<void> {
    try {
      const { limit = 10, direction = 'both' } = req.query;

      const limitNum = Math.min(parseInt(String(limit)), 100);

      const result = await new AnalyticsService().getTopConnectedCIs(
        requestOrganizationId(req), limitNum, direction as 'in' | 'out' | 'both'
      );

      res.json({
        success: true,
        data: result,
        direction,
      });
    } catch (error) {
      logger.error('Error getting top connected CIs', error);
      if (error instanceof CIListUnavailableError ||
        (typeof error === 'object' && error !== null && 'code' in error && error.code === '57014')) {
        res.status(503).json({ success: false, error: 'Top connected CI resource limit exceeded' });
        return;
      }
      res.status(500).json({ success: false, error: 'Failed to retrieve top connected CIs' });
    }
  }

  /**
   * Get dependency depth statistics
   * GET /analytics/dependency-depth
   */
  async getDependencyDepthStats(req: Request, res: Response): Promise<void> {
    await executeBoundedAnalysis(req, res, async () => ({
      status: 200,
      body: {
        success: true,
        data: await new AnalyticsService().getDependencyDepthStats(requestOrganizationId(req)),
      },
    }), {
      scope: 'analytics',
      timeoutMs: 7000,
      withDeadline: (_deadline, operation) => operation(),
      deadlineError: () => new DependencyDepthLimitError(),
      failure: error => error instanceof DependencyDepthLimitError ||
        (typeof error === 'object' && error !== null && 'code' in error && error.code === '57014')
        ? { status: 503, message: 'Dependency depth resource limit exceeded' } : null,
      internalError: 'Failed to retrieve dependency depth statistics',
    });
  }

  /**
   * Get CI change history
   * GET /analytics/change-history
   */
  async getChangeHistory(req: Request, res: Response): Promise<void> {
    try {
      const { ci_id, limit = 50 } = req.query;

      if (!ci_id) {
        res.status(400).json({
          success: false,
          error: 'Bad Request',
          message: 'CI ID is required',
        });
        return;
      }

      const id = String(ci_id);
      const organizationId = requestOrganizationId(req);
      const ci = await this.neo4jClient.getCI(id, organizationId);
      if (!ci) {
        await assertNoCIGap(organizationId, id);
        res.status(404).json({ success: false, error: 'Not Found', message: 'CI not found' });
        return;
      }
      const limitNum = Math.min(parseInt(String(limit), 10), 1000);
      const result = await readSingleCI(organizationId, id, () => this.postgresClient.query(
        `SELECT changed_at, change_type, changed_fields, previous_values, new_values, changed_by
         FROM ci_change_history WHERE ci_id = $1 AND organization_id = $2
           AND ci_incarnation_id = $3::uuid
         ORDER BY changed_at DESC, id LIMIT $4`,
        [id, organizationId, ci._incarnation_id ?? null, limitNum]
      ));
      res.json({ success: true, data: result.rows, ci_id });
    } catch (error) {
      if (error instanceof CIGapError) {
        res.status(409).json(CI_GAP_RESPONSE);
        return;
      }
      logger.error('Error getting change history', error);
      res.status(500).json({ success: false, error: 'Failed to retrieve change history' });
    }
  }

  /**
   * Resolve and bound a date range from optional query parameters.
   * Defaults to the last `defaultDays` days when unspecified, and rejects
   * ranges wider than `maxDays` or with start after end.
   */
  private resolveDateRange(
    startDateParam: unknown,
    endDateParam: unknown,
    defaultDays: number,
    maxDays: number
  ): { startDate: Date; endDate: Date } | { error: string } {
    const endDate = endDateParam ? new Date(String(endDateParam)) : new Date();
    const startDate = startDateParam
      ? new Date(String(startDateParam))
      : new Date(endDate.getTime() - defaultDays * 24 * 60 * 60 * 1000);

    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      return { error: 'start_date and end_date must be valid dates' };
    }

    if (startDate.getTime() > endDate.getTime()) {
      return { error: 'start_date must be before end_date' };
    }

    const maxRangeMs = maxDays * 24 * 60 * 60 * 1000;
    if (endDate.getTime() - startDate.getTime() > maxRangeMs) {
      return { error: `Date range must not exceed ${maxDays} days` };
    }

    return { startDate, endDate };
  }

  /**
   * Tenant-wide recent CI changes feed for the estate hub's "Live changes" (HAP-1926 BW9).
   * GET /analytics/recent-changes?window=1h|24h&limit=1..100. Rules and fences: services/recent-changes.service.ts.
   */
  async getRecentChanges(req: Request, res: Response): Promise<void> {
    const options = parseRecentChangesOptions(req.query as Record<string, unknown>);
    if ('error' in options) {
      res.status(400).json({ success: false, error: 'Bad Request', message: options.error });
      return;
    }
    await executeBoundedAnalysis(req, res, async () => {
      const organizationId = requestOrganizationId(req);
      const incarnations = await this.neo4jClient.listCIIncarnations(organizationId);
      const session = this.neo4jClient.getSession();
      try {
        const data = await readRecentChanges(this.postgresClient, session, incarnations, organizationId, options);
        return { status: 200, body: { success: true, data } };
      } finally {
        await session.close();
      }
    }, {
      scope: 'analytics',
      timeoutMs: 10_000,
      withDeadline: (_deadline, operation) => operation(),
      deadlineError: () => new CIAnalyticsLimitError(),
      failure: error => error instanceof CIAnalyticsLimitError
        ? { status: 503, message: 'Analytics resource limit exceeded' } : null,
      internalError: 'Failed to retrieve recent changes',
    });
  }

  /**
   * Get relationship type matrix (source CI type x target CI type x relationship type)
   * GET /analytics/relationship-matrix
   */
  async getRelationshipMatrix(req: Request, res: Response): Promise<void> {
    try {
      const result = await this.postgresClient.query(`
        SELECT
          sc.ci_type AS source_type,
          tc.ci_type AS target_type,
          r.relationship_type,
          COUNT(*)::int as count
        FROM cmdb.fact_ci_relationships r
        JOIN cmdb.dim_ci sc ON r.from_ci_key = sc.ci_key
        JOIN cmdb.dim_ci tc ON r.to_ci_key = tc.ci_key
        WHERE sc.is_current = true AND tc.is_current = true AND r.is_active = true
          AND sc.organization_id = $1 AND tc.organization_id = $1
        GROUP BY sc.ci_type, tc.ci_type, r.relationship_type
        ORDER BY count DESC
      `, [requestOrganizationId(req)]);

      res.json({
        success: true,
        data: result.rows,
      });
    } catch (error) {
      logger.error('Error getting relationship matrix', error);
      res.status(500).json({
        success: false,
        error: 'Failed to retrieve relationship matrix',
        message: 'Internal error',
      });
    }
  }

  /**
   * Get the caller organization's daily CI change counts, bounded to a date range (default last 30 days, max 90 days)
   * GET /analytics/change-timeline
   *
   * Counts the `audit_log` rows the CI journal appends. There is no join to current CIs, so a deleted CI still
   * counts. `organization_id` is the only tenant isolation; rows without one (pre-028) match no caller.
   */
  async getChangeTimeline(req: Request, res: Response): Promise<void> {
    const range = this.resolveDateRange(req.query.start_date, req.query.end_date, 30, 90);
    if ('error' in range) {
      res.status(400).json({ success: false, error: 'Bad Request', message: range.error });
      return;
    }

    await executeBoundedAnalysis(req, res, async () => {
      const result = await this.postgresClient.query(
        `
        SELECT
          date_trunc('day', timestamp)::date as date,
          COUNT(*) FILTER (WHERE action = 'CREATE')::int as created,
          COUNT(*) FILTER (WHERE action = 'UPDATE')::int as updated,
          COUNT(*) FILTER (WHERE action = 'DELETE')::int as deleted
        FROM audit_log
        WHERE entity_type = 'CI' AND action IN ('CREATE', 'UPDATE', 'DELETE')
          AND organization_id = $3::uuid
          AND timestamp >= $1 AND timestamp <= $2
        GROUP BY date
        ORDER BY date ASC
        `,
        [range.startDate.toISOString(), range.endDate.toISOString(), requestOrganizationId(req)]
      );
      return {
        status: 200,
        body: {
          success: true,
          data: result.rows,
          filters: {
            start_date: range.startDate.toISOString(),
            end_date: range.endDate.toISOString(),
          },
        },
      };
    }, {
      scope: 'analytics',
      timeoutMs: 10_000,
      withDeadline: (_deadline, operation) => operation(),
      deadlineError: () => new CIAnalyticsLimitError(),
      failure: error => error instanceof CIAnalyticsLimitError
        ? { status: 503, message: 'Analytics resource limit exceeded' } : null,
      internalError: 'Failed to retrieve change timeline',
    });
  }

  /**
   * Get historical health signals for a specific CI, derived from its recorded anomalies
   * (default last 7 days, max 90 days)
   * GET /analytics/health-metrics/:ciId
   *
   * Answers only rows of the caller's organization and the CI's current incarnation, the newest 1000 of the range,
   * oldest first. An anomaly carries no CPU, memory or disk figure.
   */
  async getHealthMetrics(req: Request, res: Response): Promise<void> {
    const range = this.resolveDateRange(req.query.start_date, req.query.end_date, 7, 90);
    if ('error' in range) {
      res.status(400).json({ success: false, error: 'Bad Request', message: range.error });
      return;
    }

    try {
      const ciId = req.params['ciId'] ?? '';
      const organizationId = requestOrganizationId(req);
      const incarnationId = ciIncarnationId(await this.neo4jClient.getCI(ciId, organizationId));
      if (incarnationId === null) {
        await assertNoCIGap(organizationId, ciId);
        res.status(404).json({ success: false, error: 'Not Found', message: 'CI not found' });
        return;
      }
      const result = await readSingleCI(organizationId, ciId, () => this.postgresClient.query(
        `SELECT detected_at AS timestamp, status FROM anomalies
         WHERE ci_id = $1 AND organization_id = $2 AND ci_incarnation_id = $3::uuid
           AND detected_at >= $4 AND detected_at <= $5
         ORDER BY detected_at DESC, id LIMIT 1000`,
        [ciId, organizationId, incarnationId, range.startDate.toISOString(), range.endDate.toISOString()]
      ));
      res.json({ success: true, data: result.rows.reverse() });
    } catch (error) {
      if (error instanceof CIGapError) {
        res.status(409).json(CI_GAP_RESPONSE);
        return;
      }
      logger.error('Error getting health metrics', error);
      res.status(500).json({ success: false, error: 'Failed to retrieve health metrics' });
    }
  }

  /**
   * Get dashboard summary statistics
   * GET /analytics/dashboard
   */
  async getDashboardStats(req: Request, res: Response): Promise<void> {
    const organizationId = requestOrganizationId(req);
    const session = this.neo4jClient.getSession();
    try {
      const ciCountsResult = await session.run(`
        MATCH (ci:CI)
        WHERE ci.organization_id = $organizationId
        RETURN
          COUNT(ci) as total_cis,
          COUNT(DISTINCT ci.type) as unique_types,
          COUNT(DISTINCT ci.environment) as unique_environments
      `, { organizationId });
      // "Critical" is the shared definition in services/critical-ci.ts (bsm_business_criticality tier_1 or tier_2).
      // A relationship counts once when at least one endpoint is critical; both endpoints stay in the caller's org.
      const criticalRelationshipResult = await session.run(`
        MATCH (source:CI)-[r]->(target:CI)
        WHERE source.organization_id = $organizationId AND target.organization_id = $organizationId
          AND (source.bsm_business_criticality IN $criticalTiers OR target.bsm_business_criticality IN $criticalTiers)
        RETURN COUNT(r) as critical_relationships
      `, { organizationId, ...criticalTiersParam() });

      const byTypeResult = await session.run(`
        MATCH (ci:CI)
        WHERE ci.organization_id = $organizationId
        RETURN ci.type as ci_type, COUNT(ci) as count
        ORDER BY count DESC
      `, { organizationId });

      const byStatusResult = await session.run(`
        MATCH (ci:CI)
        WHERE ci.organization_id = $organizationId
        RETURN ci.status as status, COUNT(ci) as count
        ORDER BY count DESC
      `, { organizationId });

      const byEnvironmentResult = await session.run(`
        MATCH (ci:CI)
        WHERE ci.organization_id = $organizationId AND ci.environment IS NOT NULL
        RETURN ci.environment as environment, COUNT(ci) as count
        ORDER BY count DESC
      `, { organizationId });

      // Get recent discoveries (last 10 CIs discovered by discovery workers)
      const recentDiscoveriesResult = await session.run(`
        MATCH (ci:CI)
        WHERE ci.organization_id = $organizationId AND ci.metadata CONTAINS 'discovery_provider'
        WITH ci ORDER BY ci.discovered_at DESC LIMIT 10
        RETURN ci {
          .id,
          .name,
          .type,
          .status,
          .environment,
          last_discovered: ci.discovered_at
        } as ci
      `, { organizationId });

      // Transform arrays to Record<string, number>
      const byTypeMap = byTypeResult.records.reduce((acc: Record<string, number>, record: any) => {
        const type = record.get('ci_type');
        const count = record.get('count').toNumber();
        if (type) acc[type] = count;
        return acc;
      }, {});

      const byStatusMap = byStatusResult.records.reduce((acc: Record<string, number>, record: any) => {
        const status = record.get('status');
        const count = record.get('count').toNumber();
        if (status) acc[status] = count;
        return acc;
      }, {});

      const byEnvironmentMap = byEnvironmentResult.records.reduce((acc: Record<string, number>, record: any) => {
        const env = record.get('environment');
        const count = record.get('count').toNumber();
        if (env) acc[env] = count;
        return acc;
      }, {});

      // Transform recent discoveries
      const recentDiscoveries = recentDiscoveriesResult.records.map((record: any) => {
        const ci = record.get('ci');
        const lastDiscovered = ci.last_discovered;

        // Convert Neo4j DateTime to ISO string
        let lastDiscoveredStr = null;
        if (lastDiscovered) {
          try {
            // Neo4j DateTime has year, month, day, hour, minute, second, nanosecond
            const date = new Date(Date.UTC(
              lastDiscovered.year.toNumber(),
              lastDiscovered.month.toNumber() - 1, // JS months are 0-indexed
              lastDiscovered.day.toNumber(),
              lastDiscovered.hour.toNumber(),
              lastDiscovered.minute.toNumber(),
              lastDiscovered.second.toNumber(),
              Math.floor(lastDiscovered.nanosecond.toNumber() / 1000000) // Convert nanoseconds to milliseconds
            ));
            lastDiscoveredStr = date.toISOString();
          } catch (e) {
            logger.debug('Failed to convert lastDiscovered to ISO string', e);
          }
        }

        return {
          id: ci.id,
          name: ci.name,
          type: ci.type,
          status: ci.status,
          environment: ci.environment || null,
          last_discovered: lastDiscoveredStr,
        };
      });

      // BW1/BW4/BW5/BW6: definitions live in services/estate-kpi.service.ts. A figure that cannot be computed is null
      // and named in `unavailable`; it never fails the dashboard and is never a placeholder 0.
      const totalCis = (ciCountsResult.records[0]?.get('total_cis')?.toNumber() || 0) as number;
      const estateKpis = await readEstateKpis(session, this.postgresClient, organizationId, totalCis);

      // BW7: today's snapshot, then the series and deltas. Fail-open: a history failure never fails the dashboard; it
      // leaves `kpi_history` and `kpi_delta` null and names `kpi_history` in `unavailable`. The organization is the
      // verified caller's (never query, header or body). A day with no dashboard read has no point (sparse series).
      let history: Awaited<ReturnType<typeof readEstateKpiHistory>> | null = null;
      try {
        await recordEstateKpiSnapshot(this.postgresClient, organizationId, estateKpis, totalCis);
        history = await readEstateKpiHistory(this.postgresClient, organizationId);
      } catch (error) {
        logger.warn('Estate KPI history unavailable', error);
      }

      res.json({
        total_cis: totalCis,
        by_type: byTypeMap,
        by_status: byStatusMap,
        by_environment: byEnvironmentMap,
        recent_discoveries: recentDiscoveries,
        health_score: estateKpis.health_score,
        ci_health: estateKpis.ci_health,
        critical_relationships: criticalRelationshipResult.records[0]?.get('critical_relationships')?.toNumber() || 0,
        open_drift_count: estateKpis.open_drift_count,
        configuration_coverage: estateKpis.configuration_coverage,
        unavailable: history === null ? [...estateKpis.unavailable, 'kpi_history'] : estateKpis.unavailable,
        kpi_history: history?.kpi_history ?? null,
        kpi_delta: history?.kpi_delta ?? null,
      });
    } catch (error) {
      logger.error('Error getting dashboard stats', error);
      res.status(500).json({
        success: false,
        error: 'Failed to retrieve dashboard statistics',
        message: 'Internal error',
      });
    } finally {
      await session.close();
    }
  }

  /**
   * Estate topology summary: per-category counts, capped node sample and capped edge list for the caller's
   * organization (HAP-1924). `limit` (1..500, default 200), `edge_limit` (1..1000, default 400) and
   * `includeInactive=true` are clamped/parsed, never rejected. Runs inside the HP1 `readCIList` fence, so CIs
   * with a pending or failed reconciliation operation are excluded, behind the `analytics` admission scope.
   * GET /analytics/topology-summary
   */
  async getTopologySummary(req: Request, res: Response): Promise<void> {
    const organizationId = requestOrganizationId(req);
    const options = parseTopologyOptions(req.query as Record<string, unknown>);
    await executeBoundedAnalysis(req, res, async () => {
      try {
        const body = await readCIList(organizationId, async (pending, timeout) => {
          const session = this.neo4jClient.getSession();
          try {
            return await readTopologySummary(session, organizationId, options, pending, timeout);
          } finally {
            await session.close();
          }
        });
        return { status: 200, body };
      } catch (error) {
        // A list read has no single CI to report as a 409 gap: both are the same temporary 503.
        if (error instanceof CIGapError) throw new CIListUnavailableError();
        throw error;
      }
    }, {
      scope: 'analytics',
      timeoutMs: TOPOLOGY_DEADLINE_MS,
      withDeadline: (_deadline, work) => work(),
      deadlineError: () => new TopologyDeadlineError(),
      failure: error => {
        if (error instanceof TopologyGroupLimitError) {
          return { status: 503, message: 'Topology summary resource limit exceeded' };
        }
        if (error instanceof CIListUnavailableError) {
          return { status: 503, message: CI_LIST_UNAVAILABLE_RESPONSE.message };
        }
        if (neo4jStatementTimedOut(error)) {
          return { status: 504, message: 'Topology summary timed out' };
        }
        return null;
      },
      internalError: 'Failed to retrieve topology summary',
    });
  }
}
