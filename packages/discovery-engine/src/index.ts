// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Discovery Engine Package
 *
 * Provides discovery orchestrator and workers for multi-cloud CI discovery
 */

import { DiscoveryOrchestrator as DiscoveryOrchestratorClass } from './orchestrator/discovery-orchestrator';

export { DiscoveryOrchestrator } from './orchestrator/discovery-orchestrator';
export { SSHDiscoveryWorker } from './workers/ssh-discovery.worker';
export { NmapDiscoveryWorker } from './workers/nmap-discovery.worker';
export { ActiveDirectoryDiscoveryWorker } from './workers/active-directory-discovery.worker';
export { startAISyncC4 } from './workers/ai-sync.worker';
export { startAISyncC6 } from './workers/ai-sync-c6.worker';
export { startAISyncC8 } from './workers/ai-sync-c8.worker';
export { startAISyncC9 } from './workers/ai-sync-c9.worker';

// Export ITIL enrichment module
export { ITILEnricher, ITILClassifier, LifecycleDetector } from './enrichment';

// The single production discovery scheduler (cron schedules backed by BullMQ repeatable jobs).
// It is armed only through startDiscoverySchedulingIfEnabled (DISCOVERY_SCHEDULER_ENABLED=true).
export { DiscoveryScheduler, getDiscoveryScheduler as getDiscoveryJobScheduler } from './schedulers/discovery-scheduler';
export { startDiscoverySchedulingIfEnabled, DISCOVERY_SCHEDULER_ENV } from './schedulers/scheduling-switch';

// Singleton getter for the orchestrator (manual runs and legacy-payload drain only; no scheduling)
let orchestratorInstance: DiscoveryOrchestratorClass | null = null;

export function getDiscoveryOrchestrator(): DiscoveryOrchestratorClass {
  if (!orchestratorInstance) {
    orchestratorInstance = new DiscoveryOrchestratorClass();
  }
  return orchestratorInstance;
}

// Worker manager is the orchestrator
export const getDiscoveryWorkerManager = getDiscoveryOrchestrator;
