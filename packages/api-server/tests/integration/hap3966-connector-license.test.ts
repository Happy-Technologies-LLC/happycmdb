// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-3966: an earlier release registered built-in connectors as 'MIT'. Re-registering one on a real PostgreSQL
// replaces the stored label with the license its connector.json declares.
import { resolve } from 'path';
import { getPostgresClient } from '@cmdb/database';
import { ConnectorLoader } from '../../src/utils/connector-loader';

const pg = getPostgresClient();
const remove = async () => {
  await pg.query("DELETE FROM connector_registry_cache WHERE connector_type = 'dell-emc'");
  await pg.query("DELETE FROM installed_connectors WHERE connector_type = 'dell-emc'");
};

beforeAll(remove);
afterAll(async () => {
  await remove();
  await pg.close();
});

it('updates a registry row that says MIT to the declared Apache-2.0', async () => {
  await pg.query(`INSERT INTO connector_registry_cache (connector_type, category, name, latest_version, versions, license)
    VALUES ('dell-emc', 'connector', 'Dell EMC Storage', '1.0.0', '[]', 'MIT')`);

  await new ConnectorLoader(resolve(__dirname, '../../../connectors')).loadConnector('dell-emc');

  const { rows } = await pg.query("SELECT license FROM connector_registry_cache WHERE connector_type = 'dell-emc'");
  expect(rows).toEqual([{ license: 'Apache-2.0' }]);
});
