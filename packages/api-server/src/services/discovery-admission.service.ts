// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-4349: who may start discovery, and when (docs/discovery-cutover-design.md sections b, d and e). Run and schedule
 * enable pass the checks below in order; the first failure answers. No message carries a target or configuration.
 */

import { createHash } from 'crypto';

import {
  assertDiscoveryDefinitionVolume, assertResolvedDiscoveryTarget, DISCOVERY_TARGET_REFUSED,
  hasUnsafeDiscoveryDefinitionConfig, logger, parseDiscoveryExclusions, type SafeDiscoveryScanConfig,
} from '@cmdb/common';
import { appendAuditEntry, auditChainReady, getNeo4jClient, getPostgresClient } from '@cmdb/database';

import { recordDiscoveryStop } from './discovery-audit-outbox';

const MAX_APPROVED_SCHEDULES = 5; // per organization
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ERRORS = { 400: 'Bad Request', 404: 'Not Found', 409: 'Conflict', 503: 'Service Unavailable' } as const;

export interface DiscoveryRefusal {
  status: keyof typeof ERRORS;
  body: { success: false; error: string; code: string; message: string };
}

const refusal = (status: keyof typeof ERRORS, code: string, message: string): DiscoveryRefusal =>
  ({ status, body: { success: false, error: ERRORS[status], code, message } });

/** Anything else never reaches the uuid column: it is the same miss as an unknown id. */
export const isDefinitionId = (id: string): boolean => UUID.test(id);

export const DEFINITION_NOT_FOUND_REFUSAL = refusal(404, 'DEFINITION_NOT_FOUND', 'Discovery definition not found');
const JOURNAL_UNAVAILABLE = refusal(503, 'JOURNAL_UNAVAILABLE', 'The audit journal is unavailable');

/** The stored columns a revision covers. */
export const REVISION_COLUMNS =
  'provider, method, credential_id, credential_set_id, config, field_mappings, schedule, is_active';

export interface RevisionFields {
  provider: string;
  method: string;
  credential_id?: string | null;
  credential_set_id?: string | null;
  config: unknown;
  field_mappings?: unknown;
  schedule?: string | null;
  is_active: boolean;
}

/** Every object is serialised with sorted keys, so key order never changes the hash. */
const sortedKeys = (_key: string, value: unknown): unknown =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, (value as Record<string, unknown>)[key]]))
    : value;

/** SHA-256 of what a run or schedule approval covers. Never computed for a row whose stored config is unsafe. */
export function definitionRevision(row: RevisionFields): string {
  return createHash('sha256').update(JSON.stringify({
    provider: row.provider, method: row.method, credential_id: row.credential_id ?? null,
    credential_set_id: row.credential_set_id ?? null, config: row.config, field_mappings: row.field_mappings ?? null,
    schedule: row.schedule ?? null, is_active: row.is_active,
  }, sortedKeys)).digest('hex');
}

/** The targets of a stored or incoming config: `targets`, or the one `range`. */
export function discoveryTargets(config: unknown): string[] {
  const { targets, range } = (config ?? {}) as { targets?: unknown; range?: unknown };
  return (Array.isArray(targets) ? targets : [range]).filter((target): target is string => typeof target === 'string');
}

// Hour, day of month, month, day of week.
const CRON_BOUNDS: ReadonlyArray<readonly [number, number]> = [[0, 23], [1, 31], [1, 12], [0, 7]];

/** Five UTC fields with a single-number minute, so a schedule runs at most hourly. */
function isHourlyCron(expression: string): boolean {
  const [minute = '', ...rest] = expression.trim().split(/\s+/);
  if (rest.length !== CRON_BOUNDS.length || !/^\d{1,2}$/.test(minute) || Number(minute) > 59) {
    return false;
  }
  return rest.every((field, index) => {
    const [min, max] = CRON_BOUNDS[index];
    return field.split(',').every(part => {
      const match = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
      if (match === null) {
        return false;
      }
      const [, from, to = from, step] = match;
      if (step !== undefined && (Number(step) < 1 || Number(step) > max)) {
        return false;
      }
      return from === undefined || (Number(from) >= min && Number(to) <= max && Number(from) <= Number(to));
    });
  });
}

/** The audit chain key and the journal schema: both are needed before anything starts or is switched on. */
async function journalReady(): Promise<boolean> {
  if (!auditChainReady()) {
    return false;
  }
  try {
    await getNeo4jClient().assertJournalReady();
    return true;
  } catch {
    return false;
  }
}

/** No row, off, or unreadable: off. */
async function organizationEnabled(organizationId: string): Promise<boolean> {
  try {
    const result = await getPostgresClient().query(
      'SELECT enabled FROM discovery_tenant_switches WHERE organization_id = $1', [organizationId]);
    return (result.rows[0] as { enabled?: unknown } | undefined)?.enabled === true;
  } catch {
    logger.error('Discovery organization switch unreadable');
    return false;
  }
}

/** The first refusal for running or schedule-enabling a definition, or null when every check passes. Writes nothing. */
export async function refuseDiscoveryAdmission(
  mode: 'run' | 'enable', id: string, organizationId: string, revision: unknown
): Promise<DiscoveryRefusal | null> {
  const row = isDefinitionId(id) ? (await getPostgresClient().query(
    `SELECT ${REVISION_COLUMNS} FROM discovery_definitions WHERE id = $1 AND organization_id = $2`,
    [id, organizationId])).rows[0] as RevisionFields | undefined : undefined;
  if (row === undefined) {
    return DEFINITION_NOT_FOUND_REFUSAL;
  }

  if (process.env['DISCOVERY_EXECUTION_ENABLED'] !== 'true') {
    return refusal(409, 'DISCOVERY_DISABLED', 'Discovery execution is switched off for this deployment');
  }
  if (mode === 'enable' && process.env['DISCOVERY_SCHEDULER_ENABLED'] !== 'true') {
    return refusal(409, 'SCHEDULER_DISABLED', 'Scheduled discovery is switched off for this deployment');
  }
  const exclusions = parseDiscoveryExclusions(process.env['DISCOVERY_EXCLUDED_CIDRS']);
  if (exclusions === null) {
    return refusal(409, 'EXCLUSIONS_UNCONFIGURED', 'The excluded address list is not configured');
  }
  if (!(await organizationEnabled(organizationId))) {
    return refusal(409, 'ORGANIZATION_DISABLED', 'Discovery is switched off for this organization');
  }

  const targetRefused = refusal(mode === 'run' ? 400 : 409, 'TARGET_REFUSED', DISCOVERY_TARGET_REFUSED);
  const targets = discoveryTargets(row.config);
  try {
    assertDiscoveryDefinitionVolume(targets);
  } catch {
    return targetRefused;
  }
  if (hasUnsafeDiscoveryDefinitionConfig(row.config)) {
    return refusal(409, 'CONFIG_MIGRATION_REQUIRED', 'Discovery configuration requires migration');
  }
  if (revision !== definitionRevision(row)) {
    return refusal(409, 'DEFINITION_CHANGED', 'The definition changed; read it again and send its revision');
  }
  if (row.is_active !== true) {
    return refusal(409, 'DEFINITION_INACTIVE', 'The definition is not active');
  }
  if (Boolean(row.credential_id) || Boolean(row.credential_set_id)) {
    return refusal(409, 'CREDENTIAL_RUNS_UNAVAILABLE', 'Runs with credentials are not available');
  }
  if (row.provider !== 'nmap') {
    return refusal(409, 'PROVIDER_UNSUPPORTED', 'Only the nmap provider can run');
  }
  if (row.method !== 'agentless') {
    return refusal(409, 'METHOD_UNSUPPORTED', 'Only the agentless method can run');
  }
  if (Object.values((row.config as SafeDiscoveryScanConfig).scanOptions ?? {}).some(Boolean)) {
    return refusal(409, 'SCAN_MODE_UNSUPPORTED', 'Only host discovery is available; turn every scan option off');
  }
  if (Object.keys((row.field_mappings ?? {}) as object).length > 0) {
    return refusal(409, 'FIELD_MAPPINGS_UNSUPPORTED', 'Field mappings are not applied to discovery runs');
  }

  if (mode === 'enable') {
    const schedule = row.schedule ?? '';
    if (schedule === '') {
      return refusal(409, 'SCHEDULE_MISSING', 'The definition has no schedule');
    }
    if (!isHourlyCron(schedule)) {
      return refusal(409, 'SCHEDULE_UNSUPPORTED', 'A schedule must be a 5-field UTC cron expression that runs at most hourly');
    }
    const approved = await getPostgresClient().query(
      `SELECT count(*)::int AS count FROM discovery_definitions
       WHERE organization_id = $1 AND schedule_enabled AND id <> $2`, [organizationId, id]);
    if ((approved.rows[0] as { count: number }).count >= MAX_APPROVED_SCHEDULES) {
      return refusal(409, 'SCHEDULE_LIMIT', 'The organization already has the maximum number of enabled schedules');
    }
  }

  // Last of the target checks: the only one that needs the network.
  if (targets.length === 0) {
    return targetRefused;
  }
  try {
    for (const target of targets) {
      await assertResolvedDiscoveryTarget(target, exclusions);
    }
  } catch {
    return targetRefused;
  }
  return (await journalReady()) ? null : JOURNAL_UNAVAILABLE;
}

export interface DiscoveryActor {
  actor: string;
  organizationId: string;
  ip?: string | undefined;
  userAgent?: string | undefined;
}

/**
 * The organization switch. On commits only with its audit chain entry; off never waits for the chain and leaves an
 * outbox row. Returns the refusal when turning on has no working audit path (nothing is changed then).
 */
export async function setOrganizationDiscovery(enabled: boolean, by: DiscoveryActor): Promise<DiscoveryRefusal | null> {
  if (enabled && !(await journalReady())) {
    return JOURNAL_UNAVAILABLE;
  }
  const client = await getPostgresClient().getClient();
  try {
    await client.query('BEGIN');
    // The upsert first: its row lock orders concurrent changes of one organization, so the history follows the switch.
    await client.query(
      `INSERT INTO discovery_tenant_switches (organization_id, enabled, updated_by) VALUES ($1, $2, $3)
       ON CONFLICT (organization_id) DO UPDATE
       SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = clock_timestamp()`,
      [by.organizationId, enabled, by.actor]);
    await client.query('INSERT INTO discovery_switch_history (scope, enabled) VALUES ($1, $2)', [by.organizationId, enabled]);
    if (enabled) {
      try {
        await appendAuditEntry(client, {
          entity_type: 'DISCOVERY', entity_id: by.organizationId, action: 'UPDATE', actor: by.actor, actor_type: 'user',
          changes: [], metadata: { operation: 'organization.enable' },
          ip_address: by.ip, user_agent: by.userAgent,
        }, by.organizationId);
      } catch {
        logger.error('Discovery switch audit append failed');
        await client.query('ROLLBACK');
        return JOURNAL_UNAVAILABLE;
      }
    } else {
      await recordDiscoveryStop(client, { ...by, action: 'organization.disable', entityId: by.organizationId });
    }
    await client.query('COMMIT');
    return null;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
