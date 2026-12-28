// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { Router, Request, Response } from 'express';
import type { NextFunction } from 'express';
import { getConnectorRegistry, type ConnectorMetadata } from '@cmdb/integration-framework';
import { getIntegrationManager } from '@cmdb/integration-framework/dist/core/integration-manager';
import { getPostgresClient } from '@cmdb/database';
import {
  connectorScope, connectorPredicate, scopeValues, PUBLIC_CONFIG, PUBLIC_RUN,
  CONFIG_NOT_FOUND, RUN_NOT_FOUND,
} from '@cmdb/api-server/auth/connector-scope';
import type { TokenPayload } from '@cmdb/api-server/auth/types';
import { ROLE_PERMISSIONS } from '@cmdb/api-server/auth/types';
import { assertConnectorJsonBudget, ConnectorJsonPatchBudget, ConnectorJsonPatchError, connectorJsonMerge, isConnectorJsonResultLimit, CONNECTOR_JSON_LIMIT_MESSAGE } from '@cmdb/api-server/services/connector-json-merge';
import { publicInstalledConnector } from '@cmdb/api-server/services/public-installed-connector';
import {
  isConnectionObject, sealConnection, sealConnectionUpdate, connectionValues, connectionAssignments,
  assertConnectorTargets, ConnectorTargetError, CONNECTOR_TARGET_REFUSED,
  ConnectorSecretsRequiredError, CONNECTOR_SECRETS_REQUIRED,
} from '@cmdb/common';

export const connectorsRouter = Router();
const integrationManager = getIntegrationManager();
const connectorRegistry = getConnectorRegistry();
const postgresClient = getPostgresClient();

type AuthenticatedRequest = Request & { user?: TokenPayload };
const scope = (req: Request) => connectorScope((req as AuthenticatedRequest).user);
function values(req: Request): [string | null, boolean] {
  return scopeValues((req as AuthenticatedRequest).user);
}
// Input the caller can correct is a 400 with fixed text; anything else is the generic failure.
const invalidPatch = (res: Response, error: unknown) => {
  if (error instanceof ConnectorTargetError) {
    return res.status(400).json({ error: 'Bad Request', message: CONNECTOR_TARGET_REFUSED });
  }
  if (error instanceof ConnectorSecretsRequiredError) {
    return res.status(400).json({ error: 'Bad Request', message: CONNECTOR_SECRETS_REQUIRED });
  }
  return error instanceof ConnectorJsonPatchError || isConnectorJsonResultLimit(error)
    ? res.status(400).json({ error: 'Bad Request', message: CONNECTOR_JSON_LIMIT_MESSAGE })
    : failed(res);
};
function requireConnectorWrite(req: Request, res: Response, next: NextFunction): void {
  const user = (req as AuthenticatedRequest).user;
  if (!user || !ROLE_PERMISSIONS[user._role]?.includes('write')) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  next();
}
const configColumns = PUBLIC_CONFIG.split(',').map((column: string) => `c.${column.trim()}`).join(', ');
const runColumns = PUBLIC_RUN.split(',').map((column: string) => `r.${column.trim()}`).join(', ');
const failed = (res: Response) => res.status(500).json({ error: 'Connector operation failed' });

async function ownedConfig(req: Request) {
  const result = await postgresClient.query(
    `SELECT c.id, c.organization_id FROM connector_configurations c
     WHERE c.name = $1 AND ${connectorPredicate('c', 2)}`,
    [req.params['name'], ...values(req)]
  );
  return result.rows[0] as { id: string; organization_id: string | null } | undefined;
}
async function registerCurrentConfig(configId: string, organizationId: string): Promise<void> {
  const current = await postgresClient.query(
    `SELECT c.id, c.organization_id, c.credential_id, c.enabled, c.schedule_enabled, c.schedule
     FROM connector_configurations c WHERE c.id = $1 AND c.organization_id = $2`,
    [configId, organizationId]
  );
  if (current.rows.length) {
    const row = current.rows[0];
    await integrationManager.registerConnector({
      id: row.id, organizationId: row.organization_id,
      credential_id: row.credential_id, enabled: row.enabled,
      schedule_enabled: row.schedule_enabled, schedule: row.schedule,
    });
  }
}

function publicConnectorType(metadata: ConnectorMetadata): Record<string, unknown> {
  const safe = publicInstalledConnector({
    resources: metadata.resources, configuration_schema: metadata.configuration_schema,
  });
  return {
    type: metadata.type, name: metadata.name, version: metadata.version,
    description: metadata.description, author: metadata.author,
    verified: metadata.verified, category: metadata.category,
    resources: safe['resources'], configuration_schema: safe['configuration_schema'],
  };
}

connectorsRouter.get('/types', (_req, res) => {
  res.json({ types: connectorRegistry.getAllConnectorTypes().map(publicConnectorType) });
});
connectorsRouter.get('/types/:type', (req, res) => {
  const metadata = connectorRegistry.getConnectorMetadata(req.params.type);
  if (!metadata) return res.status(404).json({ error: 'Connector type not found' });
  return res.json({ metadata: publicConnectorType(metadata) });
});

connectorsRouter.get('/', async (req, res) => {
  try {
    const result = await postgresClient.query(
      `SELECT ${configColumns},
        (SELECT r.status FROM connector_run_history r WHERE r.config_id = c.id AND r.organization_id IS NOT DISTINCT FROM c.organization_id ORDER BY r.started_at DESC LIMIT 1) AS status,
        (SELECT r.started_at FROM connector_run_history r WHERE r.config_id = c.id AND r.organization_id IS NOT DISTINCT FROM c.organization_id ORDER BY r.started_at DESC LIMIT 1) AS last_run,
        (SELECT COUNT(*) FROM connector_run_history r WHERE r.config_id = c.id AND r.organization_id IS NOT DISTINCT FROM c.organization_id) AS total_runs,
        (SELECT COUNT(*) FROM connector_run_history r WHERE r.config_id = c.id AND r.organization_id IS NOT DISTINCT FROM c.organization_id AND r.status = 'completed') AS successful_runs
       FROM connector_configurations c WHERE ${connectorPredicate('c', 1)} ORDER BY c.name`, values(req)
    );
    res.json({ connectors: result.rows.map(row => ({
      ...row,
      metrics: {
        total_runs: Number(row.total_runs),
        success_rate: Number(row.total_runs) ? Number(row.successful_runs) / Number(row.total_runs) * 100 : 0,
      },
    })) });
  } catch { failed(res); }
});

connectorsRouter.get('/:name', async (req, res) => {
  try {
    const result = await postgresClient.query(
      `SELECT ${configColumns} FROM connector_configurations c WHERE c.name = $1 AND ${connectorPredicate('c', 2)}`,
      [req.params['name'], ...values(req)]
    );
    if (!result.rows.length) return res.status(404).json(CONFIG_NOT_FOUND);
    return res.json({ connector: result.rows[0] });
  } catch { return failed(res); }
});

connectorsRouter.post('/', requireConnectorWrite, async (req, res) => {
  try {
    const { name, type, enabled = true, schedule, schedule_enabled = Boolean(schedule), connection = {}, options } = req.body;
    if (!connectorRegistry.hasConnectorType(type)) return res.status(400).json({ error: 'Unknown connector type' });
    const organizationId = scope(req).organizationId;
    if (!organizationId) return res.status(403).json({ error: 'Organization required for creation' });
    if (!isConnectionObject(connection)) {
      return res.status(400).json({ error: 'Bad Request', message: 'Connection must be an object' });
    }
    const budget = new ConnectorJsonPatchBudget();
    budget.add(connection);
    const optionsJson = budget.add(options ?? {});
    await assertConnectorTargets(connection, options, undefined);
    const installed = await postgresClient.query(
      'SELECT configuration_schema FROM installed_connectors WHERE connector_type = $1', [type]
    );
    const [connectionJson, ...secretValues] = connectionValues(
      sealConnection(connection, (installed.rows[0] as { configuration_schema?: unknown } | undefined)?.configuration_schema)
    );
    const result = await postgresClient.query(
      `INSERT INTO connector_configurations (organization_id, name, connector_type, enabled, schedule, schedule_enabled, connection, options,
         connection_secrets, connection_secrets_bytes, connection_secrets_nodes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING ${PUBLIC_CONFIG}`,
      [organizationId, name, type, enabled, schedule, schedule_enabled, connectionJson, optionsJson, ...secretValues]
    );
    await registerCurrentConfig(result.rows[0].id, organizationId);
    return res.status(201).json({ connector: result.rows[0] });
  } catch (error) { return invalidPatch(res, error); }
});

connectorsRouter.put('/:name', requireConnectorWrite, async (req, res) => {
  try {
    const { enabled, schedule, schedule_enabled, connection, options } = req.body;
    const params: unknown[] = [req.params['name'], ...values(req), enabled, schedule, schedule_enabled];
    const budget = new ConnectorJsonPatchBudget();
    const fields = [
      'enabled = COALESCE($4, c.enabled)', 'schedule = COALESCE($5, c.schedule)',
      'schedule_enabled = COALESCE($6, c.schedule_enabled)',
    ];
    // `connection` is merged and sealed in memory, never merged in SQL. A value that is not an object is ignored.
    const patch = isConnectionObject(connection) && Object.keys(connection).length > 0 ? connection : undefined;
    if (patch !== undefined) {
      budget.add(patch); // bounds the patch before it is merged and encrypted
    }
    if (!(await ownedConfig(req))) {
      return res.status(404).json(CONFIG_NOT_FOUND);
    }
    assertConnectorJsonBudget(connection, options);
    await assertConnectorTargets(connection, options, undefined);
    if (isConnectionObject(options) && Object.keys(options).length > 0) {
      fields.push(`options = ${connectorJsonMerge('c.options', options, params, budget)}`);
    }
    const update = (): string => `UPDATE connector_configurations c SET ${fields.join(', ')}, updated_at = NOW()
       WHERE c.name = $1 AND ${connectorPredicate('c', 2)} RETURNING ${configColumns}`;
    const result = patch !== undefined
      ? await postgresClient.transaction(async client => {
        const sealed = await sealConnectionUpdate(
          (sql, sqlParams) => client.query(sql, sqlParams),
          { column: 'name', value: req.params['name'], scope: values(req) }, patch
        );
        if (sealed === null) {
          return { rows: [] };
        }
        fields.push(...connectionAssignments(sealed, params));
        return client.query(update(), params);
      })
      : await postgresClient.query(update(), params);
    if (!result.rows.length) return res.status(404).json(CONFIG_NOT_FOUND);
    await integrationManager.unregisterConnector(result.rows[0].id);
    if (result.rows[0].organization_id) {
      await registerCurrentConfig(result.rows[0].id, result.rows[0].organization_id);
    }
    return res.json({ connector: result.rows[0] });
  } catch (error) { return invalidPatch(res, error); }
});

connectorsRouter.delete('/:name', requireConnectorWrite, async (req, res) => {
  try {
    const result = await postgresClient.query(
      `DELETE FROM connector_configurations c WHERE c.name = $1 AND ${connectorPredicate('c', 2)} RETURNING c.id`,
      [req.params['name'], ...values(req)]
    );
    if (!result.rows.length) return res.status(404).json(CONFIG_NOT_FOUND);
    await integrationManager.unregisterConnector(result.rows[0].id);
    return res.status(204).send();
  } catch { return failed(res); }
});

connectorsRouter.post('/:name/test', requireConnectorWrite, async (req, res) => {
  try {
    const config = await ownedConfig(req);
    if (!config) return res.status(404).json(CONFIG_NOT_FOUND);
    const result = await integrationManager.testConnector(config.id, config.organization_id);
    return res.json({ result: { success: result.success === true } });
  } catch (error) {
    if (error instanceof Error && error.message === 'CONNECTOR_NOT_FOUND') return res.status(404).json(CONFIG_NOT_FOUND);
    if (error instanceof Error && error.message === 'CONNECTOR_CREDENTIAL_UNAVAILABLE') {
      return res.status(409).json({ error: 'Connector credential reference unavailable' });
    }
    return failed(res);
  }
});

connectorsRouter.post('/:name/run', requireConnectorWrite, async (req, res) => {
  try {
    const config = await ownedConfig(req);
    if (!config) return res.status(404).json(CONFIG_NOT_FOUND);
    const result = await integrationManager.runConnector(config.id, config.organization_id);
    const run = await postgresClient.query(
      `SELECT ${runColumns} FROM connector_run_history r
       WHERE r.config_id = $1 AND r.job_id = $2 AND ${connectorPredicate('r', 3)}`,
      [config.id, result.run_id, ...values(req)]
    );
    if (!run.rows.length) return res.status(404).json(RUN_NOT_FOUND);
    return res.json({ result: run.rows[0] });
  } catch (error) {
    if (error instanceof Error && error.message === 'CONNECTOR_NOT_FOUND') return res.status(404).json(CONFIG_NOT_FOUND);
    if (error instanceof Error && error.message === 'CONNECTOR_CREDENTIAL_UNAVAILABLE') {
      return res.status(409).json({ error: 'Connector credential reference unavailable' });
    }
    return failed(res);
  }
});

connectorsRouter.get('/:name/runs', async (req, res) => {
  try {
    const config = await ownedConfig(req);
    if (!config) return res.status(404).json(CONFIG_NOT_FOUND);
    const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query['limit'] ?? '50'), 10) || 50));
    const offset = Math.max(0, Number.parseInt(String(req.query['offset'] ?? '0'), 10) || 0);
    const result = await postgresClient.query(
      `SELECT ${runColumns} FROM connector_run_history r
       WHERE r.config_id = $1 AND ${connectorPredicate('r', 2)}
       ORDER BY r.started_at DESC LIMIT $4 OFFSET $5`,
      [config.id, ...values(req), limit, offset]
    );
    return res.json({ runs: result.rows });
  } catch { return failed(res); }
});

connectorsRouter.get('/:name/runs/:runId/logs', async (req, res) => {
  try {
    const config = await ownedConfig(req);
    if (!config) return res.status(404).json(CONFIG_NOT_FOUND);
    const run = await postgresClient.query(
      `SELECT r.id FROM connector_run_history r WHERE r.id = $1 AND r.config_id = $2 AND ${connectorPredicate('r', 3)}`,
      [req.params.runId, config.id, ...values(req)]
    );
    if (!run.rows.length) return res.status(404).json(RUN_NOT_FOUND);
    const logs = await postgresClient.query(
      `SELECT id, "timestamp", level FROM connector_run_log_entries WHERE run_id = $1 ORDER BY "timestamp" ASC, sequence ASC`,
      [req.params.runId]
    );
    return res.json({ logs: logs.rows });
  } catch { return failed(res); }
});
