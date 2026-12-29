// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Anomaly Detection Engine
 * ML-based pattern recognition for CI behavior anomalies
 */

import { getPostgresClient, getNeo4jClient } from '@cmdb/database';
import { logger, ciIncarnationId } from '@cmdb/common';
import { getEventProducer, EventType } from '@cmdb/event-processor';
import * as stats from 'simple-statistics';
import {
  Anomaly,
  AnomalyType,
  AnomalySeverity,
  AnomalyStatus,
  AnomalyDetectionConfig,
} from '../types/anomaly.types';
import { v4 as uuidv4 } from 'uuid';

/** Any UUID-shaped organization id, the nil internal organization included (the shape the API accepts in a token). */
const ORGANIZATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `anomalies.ci_name` is VARCHAR(500), counted in code points; a CI name in the graph is unbounded. */
const CI_NAME_MAX = 500;

/** Server-side limit of one organization's cycle search, whose cost grows with its dependency paths, not with LIMIT. */
const CYCLE_QUERY_TIMEOUT_MS = 5000;

type GraphSession = ReturnType<ReturnType<typeof getNeo4jClient>['getSession']>;

function storedCIName(name: string): string {
  // A node may carry no name. Two UTF-16 units per code point bound the slice that has to be split.
  return typeof name === 'string' && name.length > CI_NAME_MAX
    ? Array.from(name.slice(0, 2 * CI_NAME_MAX)).slice(0, CI_NAME_MAX).join('')
    : name;
}

/** The owner a CI node carried when an anomaly was detected on it; either part may be missing on the node. */
type CIOwner = { organization_id: string | null; incarnation_id: string | null };
type DetectedAnomaly = Anomaly & CIOwner;
type OwnedAnomaly = Anomaly & { organization_id: string; incarnation_id: string };

function ownerOf(record: { get(key: string): unknown }): CIOwner {
  return {
    organization_id: record.get('organization_id') as string | null,
    incarnation_id: record.get('incarnation_id') as string | null,
  };
}

function isOwned(anomaly: DetectedAnomaly): anomaly is OwnedAnomaly {
  return typeof anomaly.organization_id === 'string' && ORGANIZATION_ID_RE.test(anomaly.organization_id)
    && ciIncarnationId(anomaly.incarnation_id) !== null;
}

/** What the log keeps of an error: its class and code, never its text. */
function errorFields(error: unknown): { error_class: string; error_code: unknown } {
  return {
    error_class: error instanceof Error ? error.constructor.name : typeof error,
    error_code: (error as { code?: unknown } | null)?.code,
  };
}

/** A search that fails is logged and has no results; it must not cost any other search its results. */
async function isolated(
  anomalyType: AnomalyType, search: () => Promise<DetectedAnomaly[]>, organizationId?: string
): Promise<DetectedAnomaly[]> {
  try {
    return await search();
  } catch (error) {
    logger.error('Anomaly detector failed', {
      anomaly_type: anomalyType, organization_id: organizationId, ...errorFields(error),
    });
    return [];
  }
}

const SEVERITY_RANK: Record<AnomalySeverity, number> = {
  [AnomalySeverity.INFO]: 0,
  [AnomalySeverity.LOW]: 1,
  [AnomalySeverity.MEDIUM]: 2,
  [AnomalySeverity.HIGH]: 3,
  [AnomalySeverity.CRITICAL]: 4,
};

/**
 * Transaction-scoped lock on one anomaly key (organization, CI, incarnation, type). Every writer that can open a row
 * (detected or investigating) takes it, which keeps one open row per key without a unique index. PostgreSQL builds
 * the key from the typed values, so the spelling of a UUID does not change the lock.
 */
export async function lockAnomalyKey(
  client: { query(text: string, params: unknown[]): Promise<unknown> },
  organizationId: string, ciId: string, incarnationId: string, anomalyType: string
): Promise<void> {
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtextextended(
       jsonb_build_array('anomaly', $1::uuid, $2::text, $3::uuid, $4::text)::text, 0))`,
    [organizationId, ciId, incarnationId, anomalyType]
  );
}
export class AnomalyDetectionEngine {
  private static instance: AnomalyDetectionEngine;
  private postgresClient = getPostgresClient();
  private neo4jClient = getNeo4jClient();
  private eventProducer = getEventProducer();
  private config: AnomalyDetectionConfig;

  private constructor() {
    this.config = this.getDefaultConfig();
  }

  static getInstance(): AnomalyDetectionEngine {
    if (!AnomalyDetectionEngine.instance) {
      AnomalyDetectionEngine.instance = new AnomalyDetectionEngine();
    }
    return AnomalyDetectionEngine.instance;
  }

  /**
   * Load configuration from database
   */
  async loadConfiguration(): Promise<void> {
    const result = await this.postgresClient.query(
      'SELECT config_value FROM system_config WHERE config_key = $1',
      ['anomaly_detection']
    );

    if (result.rows.length > 0) {
      this.config = result.rows[0].config_value;
    }

    logger.info('Anomaly detection configuration loaded', this.config);
  }

  /**
   * Run anomaly detection for all CIs
   */
  async detectAnomalies(): Promise<Anomaly[]> {
    if (!this.config.enabled) {
      logger.debug('Anomaly detection is disabled');
      return [];
    }

    logger.info('Starting anomaly detection scan');

    // Detect different types of anomalies, each detector on its own
    const changeFrequencyAnomalies = await isolated(
      AnomalyType.EXCESSIVE_CHANGES, () => this.detectChangeFrequencyAnomalies());
    const relationshipAnomalies = await this.detectRelationshipAnomalies();
    const configurationAnomalies = await isolated(
      AnomalyType.MISSING_REQUIRED_ATTRIBUTE, () => this.detectConfigurationAnomalies());

    // An anomaly no tenant can be proven to own is never stored.
    const anomalies = [
      ...changeFrequencyAnomalies,
      ...relationshipAnomalies,
      ...configurationAnomalies,
    ].filter(isOwned);

    // Store detected anomalies. One that cannot be stored or announced must not cost any other CI, of this or
    // another organization, its anomaly.
    let failed = 0;
    for (const anomaly of anomalies) {
      try {
        await this.storeAnomaly(anomaly);
      } catch (error) {
        failed += 1;
        logger.error('Anomaly could not be stored or announced', {
          ci_id: anomaly.ci_id,
          anomaly_type: anomaly.anomaly_type,
          ...errorFields(error),
        });
      }
    }

    logger.info('Anomaly detection completed', {
      total_anomalies: anomalies.length,
      failed,
      by_severity: this.groupBySeverity(anomalies),
    });

    return anomalies;
  }

  /**
   * Detect change frequency anomalies using statistical analysis. Each organization's CIs are compared only with
   * each other.
   */
  private async detectChangeFrequencyAnomalies(): Promise<DetectedAnomaly[]> {
    const anomalies: DetectedAnomaly[] = [];
    const lookbackDays = this.config.lookback_days;

    // Each graph page is bounded before serialization to SQL; global scans
    // must not share the tenant request cap or its concurrency slots.
    type ChangeRow = {
      ci_id: string; organization_id: string; incarnation_id: string; change_count: string; ci_name: string;
    };
    const rowsByOrganization = new Map<string, ChangeRow[]>();
    for await (const incarnations of this.neo4jClient.iterateUnscopedCIIncarnationPages()) {
      const result = await this.postgresClient.query(
        `SELECT
          cs.ci_id,
          current_ci."organizationId" AS organization_id,
          current_ci."incarnationId" AS incarnation_id,
          COUNT(*) as change_count,
          COALESCE(MAX(dc.ci_name), cs.ci_id) as ci_name
         FROM ci_change_statistics cs
         JOIN ci_change_history ch ON cs.ci_id = ch.ci_id
         JOIN jsonb_to_recordset($2::jsonb) AS current_ci("ciId" text, "incarnationId" uuid, "organizationId" text)
           ON ch.ci_id = current_ci."ciId" AND ch.ci_incarnation_id = current_ci."incarnationId"
           AND ch.organization_id::text = current_ci."organizationId"
         LEFT JOIN cmdb.dim_ci dc ON dc.ci_id = cs.ci_id AND dc.is_current = true
           AND dc.organization_id::text = current_ci."organizationId"
         WHERE ch.changed_at >= NOW() - ($1 * INTERVAL '1 day')
         GROUP BY cs.ci_id, current_ci."organizationId", current_ci."incarnationId"
         HAVING COUNT(*) > 0`,
        [lookbackDays, JSON.stringify(incarnations)]
      );
      for (const row of result.rows as ChangeRow[]) {
        const rows = rowsByOrganization.get(row.organization_id) ?? [];
        rows.push(row);
        rowsByOrganization.set(row.organization_id, rows);
      }
    }

    for (const changeRows of rowsByOrganization.values()) {
      if (changeRows.length < 3) {
        continue; // Need minimum sample size
      }

      // Calculate statistical measures
      const changeCounts = changeRows.map(r => parseInt(r.change_count));
      const mean = stats.mean(changeCounts);
      const stdDev = stats.standardDeviation(changeCounts);
      const threshold = mean + (this.getSensitivityMultiplier() * stdDev);

      // Identify anomalies (Z-score approach)
      for (const row of changeRows) {
        const changeCount = parseInt(row.change_count);
        const zScore = (changeCount - mean) / stdDev;

        if (changeCount > threshold && Math.abs(zScore) > 2) {
          const confidence = Math.min(Math.abs(zScore) * 30, 100);

          if (confidence >= this.config.min_confidence_score) {
            anomalies.push({
              id: uuidv4(),
              organization_id: row.organization_id,
              incarnation_id: row.incarnation_id,
              ci_id: row.ci_id,
              ci_name: row.ci_name,
              anomaly_type: AnomalyType.EXCESSIVE_CHANGES,
              severity: this.calculateSeverity(zScore),
              confidence_score: Math.round(confidence),
              detected_at: new Date(),
              description: `CI has ${changeCount} changes (${Math.round(zScore * 100)}% above normal)`,
              metrics: {
                actual_value: changeCount,
                expected_value: mean,
                deviation_percentage: ((changeCount - mean) / mean) * 100,
                historical_average: mean,
                standard_deviation: stdDev,
              },
              context: {
                lookback_days: lookbackDays,
                z_score: zScore,
              },
              status: AnomalyStatus.DETECTED,
            });
          }
        }
      }
    }

    return anomalies;
  }

  /**
   * Detect relationship anomalies (orphaned CIs, unusual dependency counts, circular dependencies)
   */
  private async detectRelationshipAnomalies(): Promise<DetectedAnomaly[]> {
    const session = this.neo4jClient.getSession();

    try {
      return [
        ...await isolated(AnomalyType.ORPHANED_CI, () => this.detectOrphanedCIs(session)),
        ...await isolated(AnomalyType.UNUSUAL_DEPENDENCY_COUNT, () => this.detectUnusualDependencyCounts(session)),
        ...await isolated(AnomalyType.CIRCULAR_DEPENDENCY, () => this.detectCircularDependencies(session)),
      ];
    } finally {
      await session.close();
    }
  }

  /** CIs with no incoming or outgoing relationships */
  private async detectOrphanedCIs(session: GraphSession): Promise<DetectedAnomaly[]> {
    const orphanedResult = await session.run(
      `MATCH (ci:CI)
       WHERE ci.organization_id IS NOT NULL AND ci.incarnation_id IS NOT NULL
       AND NOT (ci)-[]-()
       AND ci.created_at < datetime() - duration({days: 7})
       RETURN ci.id as ci_id, ci.name as ci_name, ci.ci_type as ci_type,
              ci.organization_id as organization_id, ci.incarnation_id as incarnation_id
       LIMIT 100`
    );

    return orphanedResult.records.map(record => ({
      id: uuidv4(),
      ...ownerOf(record),
      ci_id: record.get('ci_id'),
      ci_name: record.get('ci_name'),
      anomaly_type: AnomalyType.ORPHANED_CI,
      severity: AnomalySeverity.MEDIUM,
      confidence_score: 95,
      detected_at: new Date(),
      description: `CI has no relationships (potentially stale or misconfigured)`,
      metrics: {},
      context: {
        ci_type: record.get('ci_type'),
      },
      status: AnomalyStatus.DETECTED,
    }));
  }

  /** Unusual dependency counts, counting only the CI's own organization */
  private async detectUnusualDependencyCounts(session: GraphSession): Promise<DetectedAnomaly[]> {
    const dependencyResult = await session.run(
      `MATCH (ci:CI)
       WHERE ci.organization_id IS NOT NULL AND ci.incarnation_id IS NOT NULL
       MATCH (ci)-[r]->(target:CI)
       WHERE target.organization_id = ci.organization_id
       WITH ci, COUNT(r) as dep_count
       WHERE dep_count > 50
       RETURN ci.id as ci_id, ci.name as ci_name, dep_count,
              ci.organization_id as organization_id, ci.incarnation_id as incarnation_id
       LIMIT 50`
    );

    return dependencyResult.records.map(record => {
      const depCount = record.get('dep_count').toNumber();

      return {
        id: uuidv4(),
        ...ownerOf(record),
        ci_id: record.get('ci_id'),
        ci_name: record.get('ci_name'),
        anomaly_type: AnomalyType.UNUSUAL_DEPENDENCY_COUNT,
        severity: AnomalySeverity.LOW,
        confidence_score: 70,
        detected_at: new Date(),
        description: `CI has unusually high dependency count (${depCount})`,
        metrics: {
          actual_value: depCount,
          threshold_exceeded: 50,
        },
        context: {
          dependency_count: depCount,
        },
        status: AnomalyStatus.DETECTED,
      };
    });
  }

  /**
   * Circular dependencies among one organization's CIs. The search walks every path up to the cycle length, so it
   * runs once per organization under its own time limit: a graph too dense to search costs only that organization its
   * cycle anomalies of this scan.
   */
  private async detectCircularDependencies(session: GraphSession): Promise<DetectedAnomaly[]> {
    const organizations = await session.run(
      `MATCH (ci:CI)-[:DEPENDS_ON]->(:CI)
       WHERE ci.organization_id IS NOT NULL
       RETURN DISTINCT ci.organization_id as organization_id
       ORDER BY organization_id`
    );
    const anomalies: DetectedAnomaly[] = [];

    for (const organization of organizations.records) {
      const organizationId = organization.get('organization_id') as string;
      anomalies.push(...await isolated(AnomalyType.CIRCULAR_DEPENDENCY, async () => {
        const circularResult = await session.run(
          `MATCH path = (ci:CI)-[*2..5]->(ci)
           WHERE ci.organization_id = $organizationId AND ci.incarnation_id IS NOT NULL
           AND ALL(r IN relationships(path) WHERE type(r) = 'DEPENDS_ON')
           AND ALL(n IN nodes(path) WHERE n:CI AND n.organization_id = ci.organization_id)
           RETURN ci.id as ci_id, ci.name as ci_name, length(path) as cycle_length,
                  ci.organization_id as organization_id, ci.incarnation_id as incarnation_id
           LIMIT 20`,
          { organizationId },
          { timeout: CYCLE_QUERY_TIMEOUT_MS }
        );

        return circularResult.records.map(record => ({
          id: uuidv4(),
          ...ownerOf(record),
          ci_id: record.get('ci_id'),
          ci_name: record.get('ci_name'),
          anomaly_type: AnomalyType.CIRCULAR_DEPENDENCY,
          severity: AnomalySeverity.HIGH,
          confidence_score: 100,
          detected_at: new Date(),
          description: `Circular dependency detected (cycle length: ${record.get('cycle_length').toNumber()})`,
          metrics: {
            actual_value: record.get('cycle_length').toNumber(),
          },
          context: {},
          status: AnomalyStatus.DETECTED,
        }));
      }, organizationId));
    }

    return anomalies;
  }

  /**
   * Detect configuration anomalies
   */
  private async detectConfigurationAnomalies(): Promise<DetectedAnomaly[]> {
    const anomalies: DetectedAnomaly[] = [];

    // Detect missing required attributes
    const session = this.neo4jClient.getSession();

    try {
      const result = await session.run(
        `MATCH (ci:CI)
         WHERE ci.organization_id IS NOT NULL AND ci.incarnation_id IS NOT NULL
         AND ci.ci_type IN ['server', 'virtual-machine']
         AND (ci.ip_address IS NULL OR ci.hostname IS NULL)
         RETURN ci.id as ci_id, ci.name as ci_name, ci.ci_type as ci_type,
                ci.organization_id as organization_id, ci.incarnation_id as incarnation_id
         LIMIT 100`
      );

      for (const record of result.records) {
        anomalies.push({
          id: uuidv4(),
          ...ownerOf(record),
          ci_id: record.get('ci_id'),
          ci_name: record.get('ci_name'),
          anomaly_type: AnomalyType.MISSING_REQUIRED_ATTRIBUTE,
          severity: AnomalySeverity.MEDIUM,
          confidence_score: 100,
          detected_at: new Date(),
          description: `Missing required attributes (ip_address or hostname)`,
          metrics: {},
          context: {
            ci_type: record.get('ci_type'),
          },
          status: AnomalyStatus.DETECTED,
        });
      }
    } finally {
      await session.close();
    }

    return anomalies;
  }

  /**
   * Store one owned anomaly in its own transaction.
   *
   * At most one row per (organization, CI, incarnation, type) is open (detected or investigating): a repeat
   * refreshes it and keeps its id and status. With no open row, a false_positive row of the same key suppresses new
   * rows of that type for that incarnation. No other closed status suppresses: resolved and still detected opens a
   * new row.
   *
   * An event is emitted only when a row is inserted as high or critical, or an open row rises to high or critical.
   */
  private async storeAnomaly(anomaly: OwnedAnomaly): Promise<void> {
    const key = [anomaly.organization_id, anomaly.ci_id, anomaly.incarnation_id, anomaly.anomaly_type] as const;
    const sameKey = `organization_id = $1::uuid AND ci_id = $2 AND ci_incarnation_id = $3::uuid AND anomaly_type = $4`;
    const current = [
      anomaly.detected_at,
      storedCIName(anomaly.ci_name),
      anomaly.severity,
      anomaly.confidence_score,
      anomaly.description,
      JSON.stringify(anomaly.metrics),
      JSON.stringify(anomaly.context),
    ];
    const notable =
      anomaly.severity === AnomalySeverity.CRITICAL || anomaly.severity === AnomalySeverity.HIGH;

    const eventRowId = await this.postgresClient.transaction(async client => {
      await lockAnomalyKey(client, ...key);
      const open = await client.query<{ id: string; severity: AnomalySeverity }>(
        `SELECT id, severity FROM anomalies
         WHERE ${sameKey} AND status IN ('detected', 'investigating') FOR UPDATE`,
        [...key]
      );
      const row = open.rows[0];
      if (row !== undefined) {
        await client.query(
          `UPDATE anomalies
           SET detected_at = $2, ci_name = $3, severity = $4, confidence_score = $5, description = $6,
               metrics = $7, context = $8
           WHERE id = $1`,
          [row.id, ...current]
        );
        return notable && SEVERITY_RANK[anomaly.severity] > SEVERITY_RANK[row.severity] ? row.id : null;
      }
      const suppressed = await client.query(
        `SELECT 1 FROM anomalies WHERE ${sameKey} AND status = 'false_positive' LIMIT 1`,
        [...key]
      );
      if (suppressed.rows.length > 0) {
        return null;
      }
      await client.query(
        `INSERT INTO anomalies
         (organization_id, ci_id, ci_incarnation_id, anomaly_type, detected_at, ci_name, severity,
          confidence_score, description, metrics, context, id, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [...key, ...current, anomaly.id, anomaly.status]
      );
      return notable ? anomaly.id : null;
    });

    if (eventRowId !== null) {
      await this.eventProducer.emit(
        EventType.RECONCILIATION_CONFLICT as any, // Reusing existing event type
        'anomaly-detection-engine',
        {
          conflict_id: eventRowId,
          conflict_type: 'anomaly_detected',
          source_data: [
            {
              anomaly_type: anomaly.anomaly_type,
              severity: anomaly.severity,
              confidence: anomaly.confidence_score,
            },
          ],
        } as any
      );
    }
  }

  /**
   * Get sensitivity multiplier based on configuration
   */
  private getSensitivityMultiplier(): number {
    switch (this.config.sensitivity) {
      case 'high':
        return 1.5; // Detect more anomalies
      case 'medium':
        return 2.0;
      case 'low':
        return 2.5; // Detect fewer anomalies
      default:
        return 2.0;
    }
  }

  /**
   * Calculate severity based on Z-score
   */
  private calculateSeverity(zScore: number): AnomalySeverity {
    const absZScore = Math.abs(zScore);

    if (absZScore > 4) return AnomalySeverity.CRITICAL;
    if (absZScore > 3) return AnomalySeverity.HIGH;
    if (absZScore > 2) return AnomalySeverity.MEDIUM;
    return AnomalySeverity.LOW;
  }

  /**
   * Group anomalies by severity
   */
  private groupBySeverity(anomalies: Anomaly[]): Record<string, number> {
    const grouped: Record<string, number> = {};

    for (const anomaly of anomalies) {
      grouped[anomaly.severity] = (grouped[anomaly.severity] || 0) + 1;
    }

    return grouped;
  }

  /**
   * Get default configuration
   */
  private getDefaultConfig(): AnomalyDetectionConfig {
    return {
      enabled: true,
      sensitivity: 'medium',
      min_confidence_score: 70,
      check_interval_minutes: 60,
      lookback_days: 30,
      notification_enabled: true,
    };
  }
}

export function getAnomalyDetectionEngine(): AnomalyDetectionEngine {
  return AnomalyDetectionEngine.getInstance();
}
