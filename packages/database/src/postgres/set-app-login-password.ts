// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-1575 item 4: one-shot entry point of the `app-login-password` Compose service (see app-login-scram.ts).
import { AppLoginPasswordError, provisionAppLoginPassword } from './app-login-scram';
import { getPostgresClient } from './client';

async function main(): Promise<void> {
  const client = getPostgresClient();
  try {
    const result = await provisionAppLoginPassword(client, process.env);
    process.stdout.write(
      result.status === 'set'
        ? 'app-login-password: set\n'
        : 'app-login-password: the API uses the owner login (rollback mode); nothing to set\n',
    );
  } finally {
    await client.close();
  }
}

main().catch((error: unknown) => {
  // Only the rule message or the SQLSTATE: an error object can carry connection details.
  const code = (error as { code?: unknown } | null)?.code;
  process.stderr.write(
    `${
      error instanceof AppLoginPasswordError
        ? `app-login-password: ${error.message}`
        : `app-login-password: failed${typeof code === 'string' ? ` (SQLSTATE ${code})` : ''}`
    }\n`,
  );
  process.exitCode = 1;
});
