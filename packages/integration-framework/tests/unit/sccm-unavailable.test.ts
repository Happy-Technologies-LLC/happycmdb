// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * SCCM is switched off: no public entry point loads the SQL driver, looks a name up or opens a socket.
 */

import net from 'net';

import SccmConnector from '../../../connectors/sccm/src/index';

const mockDriverLoaded = jest.fn();
const mockLookup = jest.fn();
jest.mock('mssql', () => {
  mockDriverLoaded();
  return {};
});
jest.mock('dns/promises', () => ({ lookup: (...args: unknown[]) => mockLookup(...args) }));
// Importing the framework otherwise opens a Redis connection.
jest.mock('@cmdb/database', () => ({}));

const UNAVAILABLE = 'The SCCM connector is not available yet';

it.each([
  ['a usable configuration', {}],
  ['a ca_bundle that cannot be read', { ca_bundle: '/nonexistent/ca.pem' }],
])('answers every public entry point of %s without loading the driver or connecting', async (_label, extra) => {
  const connect = jest.spyOn(net, 'connect');
  const connector = new SccmConnector({
    name: 'test', type: 'sccm', enabled: true,
    connection: {
      server: 'sccm.example', database: 'CM_TEST', site_code: 'T01', username: 'test-user',
      password: 'test-password-1', ...extra,
    },
  });

  await expect(connector.testConnection()).resolves.toEqual({ success: false, message: UNAVAILABLE });
  await expect(connector.run()).rejects.toThrow(UNAVAILABLE);
  await expect(connector.initialize()).rejects.toThrow(UNAVAILABLE);
  await expect(connector.extractResource('devices')).rejects.toThrow('Connector extraction failed');
  await expect(connector.extractRelationships()).resolves.toEqual([]);
  await connector.cleanup();

  expect(mockDriverLoaded).not.toHaveBeenCalled();
  expect(mockLookup).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});
