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
 * A path must name a regular file of at most 1 MiB. An unreadable or certificate-free `ca_bundle` throws: a connector never silently falls back to
 * a weaker trust configuration.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from 'fs';
import https from 'https';

import { logger } from '@cmdb/common';

/** A CA bundle is a few KiB; the cap stops a hostile path from exhausting memory. */
const MAX_CA_BUNDLE_BYTES = 1024 * 1024;

const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/;

/**
 * Read a CA bundle file without blocking or unbounded allocation. `ca_bundle` is org-user
 * controlled, so the path may name /dev/zero, a FIFO or a huge file: open non-blocking, fstat the
 * descriptor, and read only a regular file no larger than MAX_CA_BUNDLE_BYTES.
 */
function readCaBundleFile(file: string): string {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CA_BUNDLE_BYTES) {
      throw new Error('not a bounded regular file');
    }
    const buf = Buffer.alloc(stat.size);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n === 0) {
        break;
      }
      off += n;
    }
    return buf.toString('utf8', 0, off);
  } finally {
    closeSync(fd);
  }
}

function loadCaBundle(raw: unknown, connectorId: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw new Error(`${connectorId}: ca_bundle must be a PEM string or a path to a PEM file`);
  }

  let pem = raw;
  if (!raw.includes('-----BEGIN CERTIFICATE')) {
    try {
      pem = readCaBundleFile(raw);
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
