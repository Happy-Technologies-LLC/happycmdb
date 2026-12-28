// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// packages/database/src/index.ts

// Neo4j exports
export {
  Neo4jClient, getNeo4jClient, UNSCOPED_CI_ACCESS,
  CITraversalLimitError, createCITraversalWork, runWithinCITraversalBudget, startJournalSweeper,
  MAX_CI_TRAVERSAL_NODES, MAX_CI_TRAVERSAL_WORK, CI_TRAVERSAL_QUERY_TIMEOUT_MS, REOBSERVATION_THROTTLE_HOURS,
} from './neo4j/client';
export type { CIOrganizationScope, CITraversalWork, CIEdgeRef } from './neo4j/client';
export { initializeNeo4jSchema } from './neo4j/initializer';

// HP1 reconciliation journal (v16 §3–§4)
export {
  JournalGapError, JournalAbortedError, JournalTargetMissingError, JournalUnavailableError, PlanUnrepresentableError,
  JournalConflictError, requeueFailedJournalGroup, setJournalSeam, ADMISSION_LOCK_KEY,
} from './journal/journal';
export type { JournalSeam, StoredPlan, ConflictPlan, JournalActorType, RelationshipEvidence } from './journal/journal';
export { enc, dec, isStorableString } from './journal/encoding';
export type { OversizedValue } from './journal/encoding';

// HAP-1442 AI inventory: the only writer of source-owned AI CIs (its grant token is deliberately not exported)
export { AISyncWriter, AISyncWriteRefused, AISyncSourceConflict } from './ai-inventory/ai-sync-writer';
export { AISyncCursors } from './ai-inventory/ai-sync-cursors';
export type { AISyncCursor, AISyncCursorStream } from './ai-inventory/ai-sync-cursors';
export { AIReceiptIndex } from './ai-inventory/ai-receipt-index';
export type { AIReceiptRow, AIReceiptIndexDb } from './ai-inventory/ai-receipt-index';
export type { AISyncStream, AICIWrite, AIAttributeValue } from './ai-inventory/ai-sync-writer';

// PostgreSQL exports
export { PostgresClient, getPostgresClient } from './postgres/client';
export { runMigrations, getMigrationStatus } from './postgres/migrator';
export type { MigrationStatus } from './postgres/migrator';
export { AuditService, getAuditService, appendAuditEntry, auditChainReady } from './postgres/audit.service';
export {
  UnifiedCredentialService,
  getUnifiedCredentialService
} from './postgres/unified-credential.service';
export type { CredentialFilters } from './postgres/unified-credential.service';
export {
  CredentialSetService,
  getCredentialSetService
} from './postgres/credential-set.service';
export {
  migratePlaintextCredentials
} from './postgres/credential-services/migrate-plaintext';

export { VaultBindingService, INVALID_VAULT_BINDING } from './postgres/credential-services/vault-binding.service';
export type { VaultBindingInput, VaultBindingView } from './postgres/credential-services/vault-binding.service';
export { SecretRefResolver } from './postgres/credential-services/secret-ref-resolver.service';
export type { SecretRefResolution, SecretRefResolveInput } from './postgres/credential-services/secret-ref-resolver.service';

// Data Mart exports
export { DataMartClient, getDataMartClient, resetDataMartClient } from './clients/datamart.client';

// Redis exports
export { RedisClient, getRedisClient } from './redis/client';
export { ScheduleConfigStore, getScheduleConfigStore } from './redis/schedule-config-store';
export type { PersistedScheduleConfig, ScheduleConfigDefaults } from './redis/schedule-config-store';

// BullMQ exports
export { QueueManager, queueManager, QUEUE_NAMES, closeQueueManagerConnection } from './bullmq/queue-manager';

// OAuth substrate exports (connector-core bindings)
export {
  CmdbSecretCipher,
  getCmdbSecretCipher,
  CmdbOAuthCredentialStore,
  CmdbOAuthStateStore,
  ServiceNowOAuthClient,
  createOAuthSubstrate,
  getOAuthSubstrate,
  resetOAuthSubstrate,
  SERVICENOW_PROVIDER_ID,
} from './oauth/index';
export type { ServiceNowOAuthConfig } from './oauth/index';
