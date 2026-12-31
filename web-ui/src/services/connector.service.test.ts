// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0
// HAP-4302: the Apollo client keeps partial results (`errorPolicy: 'all'`), so a GraphQL refusal does not throw by
// default. The configuration read and the run, enable, disable and delete writes must reject instead. The real client
// and service; a stubbed fetch plays /graphql.
import { beforeEach, describe, expect, it, vi } from 'vitest';

let answer: unknown;
let operations: string[] = [];

vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
  operations.push(JSON.parse(String(init.body)).operationName);
  return new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } });
});

// Dynamic on purpose: the client must be created after fetch is stubbed.
const { connectorService } = await import('./connector.service');

const refusal = (code: string, message: string) => ({
  data: null,
  errors: [{ message, extensions: { code } }],
});

const CALLS = [
  ['ConnectorConfiguration', () => connectorService.getConnectorConfiguration('cfg-1')],
  ['RunConnector', () => connectorService.runConnector('cfg-1')],
  ['EnableConnectorConfiguration', () => connectorService.enableConnectorConfiguration('cfg-1')],
  ['DisableConnectorConfiguration', () => connectorService.disableConnectorConfiguration('cfg-1')],
  ['DeleteConnectorConfiguration', () => connectorService.deleteConnectorConfiguration('cfg-1')],
] as const;

beforeEach(() => {
  operations = [];
});

describe('connector service refusals', () => {
  it.each(CALLS)('%s rejects a FORBIDDEN GraphQL result with the server reason', async (operation, call) => {
    answer = refusal('FORBIDDEN', 'Organization claim required');

    await expect(call()).rejects.toMatchObject({
      graphQLErrors: [{ message: 'Organization claim required', extensions: { code: 'FORBIDDEN' } }],
    });
    expect(operations).toEqual([operation]);
  });

  it('a read of an unknown configuration rejects with NOT_FOUND', async () => {
    answer = refusal('NOT_FOUND', 'Configuration not found');

    await expect(connectorService.getConnectorConfiguration('gone')).rejects.toMatchObject({
      graphQLErrors: [{ extensions: { code: 'NOT_FOUND' } }],
    });
  });

  it('an accepted delete still resolves with the server result', async () => {
    answer = { data: { deleteConnectorConfiguration: { success: true, message: 'Configuration deleted successfully' } } };

    await expect(connectorService.deleteConnectorConfiguration('cfg-1')).resolves.toMatchObject({ success: true });
  });
});
