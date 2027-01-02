// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * CMDB Common Package
 *
 * Shared TypeScript types, utilities, and constants for the CMDB platform.
 * This package is used across all other packages in the monorepo.
 *
 * @packageDocumentation
 */

// Export all types
export * from './types';

// Export logger utilities
export { createLogger, createChildLogger, logger, log } from './utils/logger';
export { MAX_CI_ANALYTICS_NODES, CIAnalyticsLimitError } from './utils/ci-incarnation';
export type { LoggerOptions, LogLevel } from './utils/logger';

// Export validation utilities
export { validate, validators, schemas } from './utils/validators';
export type { ValidationResult } from './utils/validators';
export {
  ciSchema,
  ciInputSchema,
  ciUpdateSchema,
  relationshipSchema,
  discoveryJobSchema,
  discoveredCISchema,
  paginationSchema,
  queryFiltersSchema,
} from './utils/validators';

// Export retry utilities
export { withRetry } from './utils/retry';
export { ciIncarnationId } from './utils/ci-incarnation';
export { parseStoredMetadata } from './utils/stored-metadata';
export {
  safeDiscoveryScanConfig, strictDiscoveryDefinitionConfig, publicDiscoveryDefinitionConfig,
  hasUnsafeDiscoveryDefinitionConfig, parseStoredDiscoveryDefinitionConfig, type SafeDiscoveryScanConfig,
} from './utils/discovery-scan-config';
export {
  DISCOVERY_TARGET_REFUSED, assertDiscoveryAddress, assertDiscoveryHostname,
  assertDiscoveryRange, resolveDiscoveryHost, connectDiscoveryHost, assertDiscoveryScanVolume,
  assertDiscoveryDefinitionVolume, parseDiscoveryExclusions, assertDiscoveryTarget, assertResolvedDiscoveryTarget,
  type DiscoveryExclusions,
} from './security/discovery-egress';
export { resolveConnectorHost, connectConnectorHost } from './security/connector-egress';
export { CONNECTOR_TARGET_REFUSED, ConnectorTargetError, assertConnectorTargets } from './security/connector-targets';
export type { RetryOptions } from './utils/retry';

// Export queue management
export { UnrecoverableError } from 'bullmq';
export * from './queues';
export { getQueueManager } from './queues/queue-manager';
export { QUEUE_NAMES, DISCOVERY_RETENTION } from './queues/queue-config';
export type { EnhancedQueueManager } from './queues/queue-manager';

// Export metrics
export * from './metrics';

// Export config
export type { ConfigSchema } from './config/config.schema';
export { BCRYPT_ROUNDS_MIN, BCRYPT_ROUNDS_MAX, BCRYPT_ROUNDS_DEFAULT } from './config/config.schema';
export { getConfigLoader, getConfig, loadConfig, ConfigurationLoader } from './config/config.loader';

// Export secrets
export { SecretsManager, getSecretsManager, initializeSecretsManager } from './secrets/secrets-manager';
export type { SecretsProvider } from './secrets/secrets-manager';

// Export logging
export * from './logging';

// Export tracing (TEMPORARILY DISABLED due to OpenTelemetry API version issues)
// export * from './tracing';

// Export encryption service
export { EncryptionService, getEncryptionService, resetEncryptionService } from './services/encryption.service';

// HAP-4188: split-and-encrypt of connector connection secrets
export {
  CONNECTOR_SECRETS_REQUIRED,
  ConnectorSecretsRequiredError,
  CONNECTOR_SECRETS_UNREADABLE,
  CONNECTION_COLUMNS,
  isConnectionObject,
  splitConnection,
  sealConnection,
  openConnection,
  mergeConnectionPatch,
  selectConnectionForUpdate,
  sealConnectionUpdate,
  connectionValues,
  connectionAssignments,
  type SealedConnection,
  type ConnectorQuery,
} from './security/connector-secrets';

// Export credential protocol adapter
export {
  CredentialProtocolAdapter,
  type AwsCredentialIdentity,
  type AzureClientSecretConfig,
  type GCPServiceAccountCredentials,
  type SSHConfig,
  type SNMPConfig,
  type WinRMConfig,
  type KubernetesConfig,
  type LDAPConfig,
  type RedfishConfig,
  type ProxmoxConfig,
} from './services/credential-protocol-adapter';

// HAP-3525: secret_ref credential shape rules and the Vault KV v2 adapter
export {
  INVALID_SECRET_REF,
  SECRET_REF_PROTOCOLS,
  isSecretRefCredentials,
  parseSecretRefCredentials,
  pathWithinPrefix,
  isSecretPath,
  isSecretField,
  isVaultMount,
  isPathPrefix,
  isVaultAddressShape,
  vaultAddressUrl,
  tenantVaultAddressUrl,
  type SecretRef,
  type SecretRefProtocol,
  type SecretRefParse,
} from './services/secret-ref';
export {
  VaultKvV2Adapter,
  type VaultBindingForRead,
  type VaultReadFailure,
  type VaultReadResult,
} from './services/vault-kv-adapter';

// Export security validators (SQL/Cypher injection prevention)
export {
  validateTableName,
  validateTableNames,
  validateCISortField,
  validateConnectorSortField,
  validateConnectorConfigSortField,
  validateConnectorRunSortField,
  validateSortDirection,
  escapePostgresIdentifier,
  containsSQLInjectionPatterns,
  VALID_TABLE_NAMES,
  VALID_CI_SORT_FIELDS,
  VALID_CONNECTOR_SORT_FIELDS,
  VALID_CONNECTOR_CONFIG_SORT_FIELDS,
  VALID_CONNECTOR_RUN_SORT_FIELDS,
  VALID_SORT_DIRECTIONS,
} from './security/sql-validators';

export {
  validateNodeLabel,
  validateRelationshipType,
  validateCIProperty,
  sanitizeCITypeForLabel,
  buildSafeCypherLabel,
  escapeCypherIdentifier,
  containsCypherInjectionPatterns,
  VALID_NODE_LABELS,
  VALID_RELATIONSHIP_TYPES,
  VALID_CI_PROPERTIES,
} from './security/cypher-validators';
export {
  MAX_HOSTNAME_LENGTH, MAX_NETWORK_LENGTH, MAX_AFFINITY_ITEMS, MAX_IPV4_LENGTH,
  CredentialInputBoundsError, assertAffinityBounds, assertMatchContextBounds,
} from './security/credential-affinity-limits';
