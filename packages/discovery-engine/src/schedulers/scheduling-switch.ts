// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Default-off activation gate for scheduled discovery (HAP-546).
 *
 * `DiscoveryScheduler` plus `SchedulerSyncService` are the single production discovery
 * scheduler. Arming them enqueues BullMQ repeatables that scan customer networks, so only the
 * exact string `true` arms them; every other value (unset, empty, `TRUE`, `1`, `false`) is off.
 * Off performs no work: no scheduler is constructed and neither the queue manager nor the
 * database is touched.
 */

import { logger } from '@cmdb/common';

import { getDiscoveryScheduler } from './discovery-scheduler';
import { getSchedulerSyncService } from './scheduler-sync.service';

export const DISCOVERY_SCHEDULER_ENV = 'DISCOVERY_SCHEDULER_ENABLED';

/**
 * Start the discovery scheduler and its definition sync service when the switch is on.
 * A start failure rejects (startup fails closed). Returns whether scheduling was armed.
 */
export async function startDiscoverySchedulingIfEnabled(
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  if (env[DISCOVERY_SCHEDULER_ENV] !== 'true') {
    logger.info(`Discovery scheduling is off (${DISCOVERY_SCHEDULER_ENV} is not "true")`);
    return false;
  }

  // Scheduler first: the sync service's initial syncSchedules() must run against a started scheduler.
  await getDiscoveryScheduler().start();
  await getSchedulerSyncService().start();
  logger.info('Discovery scheduling started');
  return true;
}
