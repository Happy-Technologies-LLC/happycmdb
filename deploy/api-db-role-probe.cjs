// HAP-1562 done-when 3: READ-ONLY probe of the role the API's PostgreSQL connection runs as.
// Run inside the api-server container so it uses the API's own POSTGRES_* settings (never prints them):
//   docker compose ... exec -T api-server node - < deploy/api-db-role-probe.cjs
// One SELECT in a READ ONLY transaction, rolled back. Prints current_user and rolsuper; exits 0 only for
// rolsuper=false, 2 for a superuser connection, 1 when the probe itself fails.
// Limitation (HAP-3751): the Client below sets no `ssl` option, so with PostgreSQL TLS on (HAP-1643) the probe still
// connects in cleartext; it relies on the server keeping `host` (not `hostssl`) rules. It does not check the TLS settings.
const { Client } = require('pg');

const env = process.env;
const client = new Client({
  host: env.POSTGRES_HOST, port: Number(env.POSTGRES_PORT), database: env.POSTGRES_DB,
  user: env.POSTGRES_USER, password: env.POSTGRES_PASSWORD, application_name: 'hap1562-role-probe',
  statement_timeout: 5000, connectionTimeoutMillis: 5000,
});

(async () => {
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    // Pin the lookups to the catalog (pg_temp last) so a search_path set on the role cannot shadow pg_roles.
    await client.query('SET LOCAL search_path = pg_catalog, pg_temp');
    const { rows } = await client.query(
      'SELECT current_user::text AS current_user, rolsuper FROM pg_roles WHERE rolname = current_user');
    await client.query('ROLLBACK');
    const [row] = rows;
    console.log(`current_user=${row.current_user} rolsuper=${row.rolsuper}`);
    process.exitCode = row.rolsuper === false ? 0 : 2;
  } finally {
    await client.end();
  }
})().catch(error => {
  // SQLSTATE/errno only: a connection error message can carry connection details.
  console.error(`probe failed: ${error.code ?? 'unknown error'}`);
  process.exitCode = 1;
});
