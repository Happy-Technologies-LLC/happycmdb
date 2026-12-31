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

// The server's shapes: `connectorConfiguration` is nullable in the schema, so a failed read carries a null field;
// the four mutations are non-null, so a refused one carries `data: null`.
const refusal = (code: string, message: string, data: Record<string, null> | null = null) => ({
  data,
  errors: [{ message, extensions: { code } }],
});

const MUTATIONS = [
  ['RunConnector', () => connectorService.runConnector('cfg-1')],
  ['EnableConnectorConfiguration', () => connectorService.enableConnectorConfiguration('cfg-1')],
  ['DisableConnectorConfiguration', () => connectorService.disableConnectorConfiguration('cfg-1')],
  ['DeleteConnectorConfiguration', () => connectorService.deleteConnectorConfiguration('cfg-1')],
] as const;

beforeEach(() => {
  operations = [];
});

describe('connector service refusals', () => {
  it('a refused configuration read rejects with FORBIDDEN and the server reason', async () => {
    answer = refusal('FORBIDDEN', 'Organization claim required', { connectorConfiguration: null });

    await expect(connectorService.getConnectorConfiguration('cfg-1')).rejects.toMatchObject({
      graphQLErrors: [{ message: 'Organization claim required', extensions: { code: 'FORBIDDEN' } }],
    });
  });

  it.each(MUTATIONS)('%s rejects a FORBIDDEN GraphQL result with the server reason', async (operation, call) => {
    answer = refusal('FORBIDDEN', 'Organization claim required');

    await expect(call()).rejects.toMatchObject({
      graphQLErrors: [{ message: 'Organization claim required', extensions: { code: 'FORBIDDEN' } }],
    });
    expect(operations).toEqual([operation]);
  });

  it('a read of an unknown configuration rejects with NOT_FOUND', async () => {
    answer = refusal('NOT_FOUND', 'Configuration not found', { connectorConfiguration: null });

    await expect(connectorService.getConnectorConfiguration('gone')).rejects.toMatchObject({
      graphQLErrors: [{ extensions: { code: 'NOT_FOUND' } }],
    });
  });

  it('an accepted delete still resolves with the server result', async () => {
    answer = { data: { deleteConnectorConfiguration: { success: true, message: 'Configuration deleted successfully' } } };

    await expect(connectorService.deleteConnectorConfiguration('cfg-1')).resolves.toMatchObject({ success: true });
  });
});
