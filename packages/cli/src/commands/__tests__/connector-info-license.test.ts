// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-3966: `connector info` reads the API's { success, data } envelope and names an undeclared license.
import { Command } from 'commander';
import axios from 'axios';
import { ConnectorListCommand } from '../connector-list.command';

jest.mock('axios');
jest.mock('chalk', () => {
  const style = (value: unknown) => String(value);
  return { __esModule: true, default: {
    cyan: style, red: style, green: style, gray: style, yellow: style, blue: style, magenta: style, bold: style,
  } };
});
jest.mock('ora', () => ({
  __esModule: true,
  default: () => {
    const spinner = { succeed: jest.fn(), fail: jest.fn() };
    return { ...spinner, start: () => spinner };
  },
}));

async function info(connector: Record<string, unknown>, ...flags: string[]): Promise<string> {
  (axios.get as jest.Mock).mockResolvedValue({ data: { success: true, data: connector } });
  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  const command = new Command();
  new ConnectorListCommand('http://example.invalid').register(command);
  await command.parseAsync(['node', 'happycmdb', 'info', 'acme', ...flags]);
  return log.mock.calls.flat().join('\n');
}

// Tags print after the License line, so finding them shows the whole entry was rendered.
const ENTRY = { connector_type: 'acme', name: 'Acme', category: 'connector', tags: ['itsm'] };

it('prints the declared license of a registry connector', async () => {
  const output = await info({ ...ENTRY, license: 'BSD-3-Clause' }, '--registry');

  expect(output).toContain('Name: Acme');
  expect(output).toContain('License: BSD-3-Clause');
});

it('says Not declared for a registry connector with a null license', async () => {
  expect(await info({ ...ENTRY, license: null }, '--registry')).toContain('License: Not declared');
});

it('claims nothing about the license of an installed connector, whose API response has no license field', async () => {
  const output = await info(ENTRY);

  expect(output).toContain('itsm');
  expect(output).not.toContain('License');
});
