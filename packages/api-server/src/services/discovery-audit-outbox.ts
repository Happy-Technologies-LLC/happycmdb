// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-4349: a discovery stop (organization switch off, schedule disable) must work without the audit chain
 * (docs/discovery-cutover-design.md section d). The stop commits an outbox row with its own change; this drainer
 * appends the chain entry once the chain is available.
 */

import { isIP } from 'net';

import { logger } from '@cmdb/common';
import { appendAuditEntry, getPostgresClient } from '@cmdb/database';

const DRAIN_INTERVAL_MS = 60_000;

export interface DiscoveryStop {
  actor: string;
  organizationId: string;
  action: 'organization.disable' | 'schedule.disable';
  entityId: string;
  ip?: string | undefined;
  userAgent?: string | undefined;
}

interface OutboxRow {
  actor: string;
  organization_id: string;
  action: DiscoveryStop['action'];
  entity_id: string;
  ip_address: string | null;
  user_agent: string | null;
  occurred_at: Date;
}

/** On the stop's own transaction. */
export async function recordDiscoveryStop(
  client: { query(text: string, params: unknown[]): Promise<unknown> },
  stop: DiscoveryStop
): Promise<void> {
  // INET refuses anything else, a zone id included; an odd address is left out rather than failing the stop.
  const ip = isIP(stop.ip ?? '') !== 0 && !stop.ip.includes('%') ? stop.ip : null;
  await client.query(
    `INSERT INTO discovery_audit_outbox (actor, organization_id, action, entity_id, ip_address, user_agent)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [stop.actor, stop.organizationId, stop.action, stop.entityId, ip, stop.userAgent ?? null]
  );
}

/**
 * Append each pending stop once: removing the row claims it (a second replica then gets no row back), and a failed
 * append rolls the claim back for the next tick.
 */
export async function drainDiscoveryAuditOutbox(): Promise<void> {
  const postgres = getPostgresClient();
  const pending = await postgres.query('SELECT id FROM discovery_audit_outbox ORDER BY occurred_at');
  for (const { id } of pending.rows as Array<{ id: string }>) {
    const client = await postgres.getClient();
    try {
      await client.query('BEGIN');
      const row = (await client.query('DELETE FROM discovery_audit_outbox WHERE id = $1 RETURNING *', [id])).rows[0] as
        OutboxRow | undefined;
      if (row !== undefined) {
        await appendAuditEntry(client, {
          entity_type: 'DISCOVERY', entity_id: row.entity_id, action: 'UPDATE', actor: row.actor, actor_type: 'user',
          changes: [], metadata: { operation: row.action, stopped_at: row.occurred_at.toISOString() },
          ip_address: row.ip_address ?? undefined, user_agent: row.user_agent ?? undefined,
        }, row.organization_id);
      }
      await client.query('COMMIT');
    } catch {
      await client.query('ROLLBACK');
      logger.error('Discovery audit outbox append failed; retrying next interval');
    } finally {
      client.release();
    }
  }
}

/** Drain now and every 60 s, whatever the discovery switches say. Returns a stop function. */
export function startDiscoveryAuditDrainer(): () => void {
  let running = false;
  const drain = (): void => {
    if (running) {
      return;
    }
    running = true;
    drainDiscoveryAuditOutbox()
      .catch(() => logger.error('Discovery audit outbox drain failed; retrying next interval'))
      .finally(() => {
        running = false;
      });
  };
  drain();
  const timer = setInterval(drain, DRAIN_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
