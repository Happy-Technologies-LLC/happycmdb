// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Shared TLS trust configuration for connectors (HAP-3280, PQC phase A).
 *
 * Connection options read from `config.connection`:
 *   - `ca_bundle`: PEM text, or a path to a PEM file, naming the CA(s) that sign the appliance
 *     certificate. It REPLACES Node's built-in trust store for this connector (private-CA appliances).
 *   - `verify_ssl`: verification is ON unless this is exactly `false` (explicit opt-out; logs a warning).
 *
 * An unreadable or certificate-free `ca_bundle` throws: a connector never silently falls back to
 * a weaker trust configuration.
 */

import { readFileSync } from 'fs';
import https from 'https';

import { logger } from '@cmdb/common';

const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/;

function loadCaBundle(raw: unknown, connectorId: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw new Error(`${connectorId}: ca_bundle must be a PEM string or a path to a PEM file`);
  }

  let pem = raw;
  if (!raw.includes('-----BEGIN')) {
    try {
      pem = readFileSync(raw, 'utf8');
    } catch {
      // Name the option, not the OS error: the path may be operator-private.
      throw new Error(`${connectorId}: ca_bundle file could not be read`);
    }
  }
  if (!PEM_CERTIFICATE.test(pem)) {
    throw new Error(`${connectorId}: ca_bundle contains no PEM certificate`);
  }
  return pem;
}

/**
 * Build the https.Agent a connector hands to axios. Verifies the server certificate and host name
 * unless the connection explicitly sets `verify_ssl: false`.
 */
export function buildConnectorHttpsAgent(
  connection: Record<string, unknown>,
  connectorId: string
): https.Agent {
  const ca = loadCaBundle(connection['ca_bundle'], connectorId);

  if (connection['verify_ssl'] === false) {
    logger.warn(
      `${connectorId}: verify_ssl=false, TLS certificate verification is DISABLED for this connector; ` +
        'set ca_bundle to the appliance CA instead'
    );
    return new https.Agent({ rejectUnauthorized: false });
  }

  return new https.Agent({ rejectUnauthorized: true, ...(ca !== undefined ? { ca } : {}) });
}
