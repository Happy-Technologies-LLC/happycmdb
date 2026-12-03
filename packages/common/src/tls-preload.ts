// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * TLS key-exchange group preload (HAP-3281, PQC phase C).
 *
 * Load with `node --require <this file>` (every service image's CMD does) so it runs before any network
 * code. It sets `tls.DEFAULT_ECDH_CURVE`, which `https`, axios, pg, ioredis, neo4j-driver and global
 * `fetch` all inherit when the caller passes no `ecdhCurve` of its own. Without it Node offers its OpenSSL
 * default groups, which do not include MLKEM1024, so a MLKEM1024-only peer fails the handshake.
 *
 * `TLS_GROUPS` overrides the default. Internal-only clients and servers (both ends are ours) should pass
 * `ecdhCurve: 'MLKEM1024'` explicitly instead of relying on this process-wide default, which keeps the
 * classical fallbacks for third-party servers.
 *
 * An unusable list (a typo, or a runtime whose OpenSSL has no ML-KEM) throws at process start: a refused
 * start is safer than a service that silently negotiates something else. This module is NOT re-exported
 * from the package index: importing it has the side effect.
 */
import tls = require('node:tls');

export const DEFAULT_TLS_GROUPS = 'MLKEM1024:X25519MLKEM768:X25519';

export function resolveTlsGroups(env: NodeJS.ProcessEnv): string {
  // An empty TLS_GROUPS (compose `TLS_GROUPS=` with no value) means "unset", not an empty group list.
  const configured = env['TLS_GROUPS']?.trim();
  return configured !== undefined && configured !== '' ? configured : DEFAULT_TLS_GROUPS;
}

const groups = resolveTlsGroups(process.env);
try {
  // Throws "Failed to set ECDH curve" for a group list this OpenSSL does not know.
  tls.createSecureContext({ ecdhCurve: groups });
} catch (err) {
  throw new Error(
    `TLS_GROUPS "${groups}" is not usable by this runtime's OpenSSL (${process.versions.openssl}): ${
      err instanceof Error ? err.message : String(err)
    }`
  );
}
(tls as { DEFAULT_ECDH_CURVE: string }).DEFAULT_ECDH_CURVE = groups;
