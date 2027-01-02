// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// Export classes for library usage
export { RestAPIServer } from './rest/server';
export { ciRoutes } from './rest/routes/ci.routes';
export { discoveryRoutes } from './rest/routes/discovery.routes';
export { relationshipRoutes } from './rest/routes/relationship.routes';
export { reconciliationRoutes } from './rest/routes/reconciliation.routes';
export { CIController } from './rest/controllers/ci.controller';
export { ReconciliationController } from './rest/controllers/reconciliation.controller';

// Start server when executed as main module
import { RestAPIServer, listenTargetFromEnv } from './rest/server';
import { logger } from '@cmdb/common';
import { getPostgresClient, startJournalSweeper } from '@cmdb/database';
import { checkDbRole } from './db-role-guard';
import {
  getDiscoveryOrchestrator, startDiscoverySchedulingIfEnabled, startAISyncC4, startAISyncC6, startAISyncC8, startAISyncC9,
} from '@cmdb/discovery-engine';
import { getAnomalyDetectionEngine } from '@cmdb/ai-ml-engine';
import { loadConnectorsAtStartup } from './utils/connector-loader';
import { getWebSocketService } from './services/websocket.service';
import { createGraphQLServer } from './graphql/server';
import { startDiscoveryAuditDrainer } from './services/discovery-audit-outbox';

const { port: PORT, host: HOST } = listenTargetFromEnv(process.env);

async function startServer() {
  try {
    logger.info('Starting HappyCMDB API Server', { port: PORT, host: HOST });

    // HAP-1575: flag (or, with REQUIRE_NON_SUPERUSER_DB=true, refuse) a superuser/BYPASSRLS login before any
    // startup write or listen.
    await checkDbRole(getPostgresClient().pool);

    // Load built-in connectors into database
    logger.info('Loading built-in connectors...');
    await loadConnectorsAtStartup();
    logger.info('Built-in connectors loaded successfully');

    const server = new RestAPIServer(PORT, HOST);

    // Mount GraphQL onto the same Express app, before the catch-all error handler.
    try {
      await createGraphQLServer(server.getApp());
      logger.info('GraphQL endpoint mounted at /graphql');
    } catch (err) {
      logger.error('Failed to mount GraphQL endpoint', err);
    }
    server.setupErrorHandling();

    const httpServer = server.start();

    // Initialize WebSocket service for real-time updates
    const wsService = getWebSocketService();
    wsService.initialize(httpServer);
    logger.info('WebSocket service initialized');

    // HP1 v16 §4.3: recover pending journaled CI writes every 15 s.
    startJournalSweeper();

    // HAP-4349: append discovery stops to the audit chain, whatever the discovery switches say.
    startDiscoveryAuditDrainer();

    // Start discovery workers
    const discoveryOrchestrator = getDiscoveryOrchestrator();
    await discoveryOrchestrator.start();
    logger.info('Discovery workers started');

    // HAP-546: scheduled discovery is armed only by DISCOVERY_SCHEDULER_ENABLED=true (default off); a start failure exits 1.
    await startDiscoverySchedulingIfEnabled();

    // HAP-1444: the HappyLab C4 release sync runs only when the server names C4 (an http(s) URL without userinfo).
    await startAISyncC4(process.env['HAPPYLAB_C4_URL']);
    // HAP-1448: the HIVE C6 receipt index sync, likewise gated on HIVE_C6_URL.
    await startAISyncC6(process.env['HIVE_C6_URL']);
    // HAP-1354: the Hive Cell C8 cell inventory sync, likewise gated on HIVECELL_C8_URL.
    await startAISyncC8(process.env['HIVECELL_C8_URL']);
    // HAP-1447: the HappyHive C9 delivery-definition sync, likewise gated on HAPPYHIVE_C9_URL.
    await startAISyncC9(process.env['HAPPYHIVE_C9_URL']);

    // Start anomaly detection job
    const anomalyEngine = getAnomalyDetectionEngine();
    await anomalyEngine.loadConfiguration();

    // Run anomaly detection every hour
    const runAnomalyDetection = async () => {
      try {
        logger.info('Running scheduled anomaly detection');
        const anomalies = await anomalyEngine.detectAnomalies();
        logger.info(`Anomaly detection completed: ${anomalies.length} anomalies detected`);
      } catch (error) {
        logger.error('Error running scheduled anomaly detection', error);
      }
    };

    // Run initial detection after 5 minutes
    setTimeout(runAnomalyDetection, 5 * 60 * 1000);

    // Schedule periodic detection (every hour)
    setInterval(runAnomalyDetection, 60 * 60 * 1000);
    logger.info('Anomaly detection scheduler started (runs every hour)');

    logger.info('API Server started successfully', {
      port: PORT,
      env: process.env['NODE_ENV'] || 'development'
    });

    // Graceful shutdown
    const shutdown = (signal: string) => {
      logger.info(`Received ${signal}, shutting down gracefully...`);
      process.exit(0);
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));

  } catch (error) {
    logger.error('Fatal error starting server', error);
    process.exit(1);
  }
}

// Start server
startServer();
