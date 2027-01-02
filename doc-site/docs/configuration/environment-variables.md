---
title: Environment Variables
description: Complete reference for all HappyCMDB environment variables
---

# Environment Variables

Complete reference for configuring HappyCMDB platform through environment variables.

## Core Application Settings

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `NODE_ENV` | Yes | `development` | Application environment (`development`, `staging`, `production`) |
| `API_PORT` | No | `3000` | API server port |
| `LOG_LEVEL` | No | `info` | Logging level (`trace`, `debug`, `info`, `warn`, `error`, `fatal`) |
| `LOG_FORMAT` | No | `json` | Log format (`json`, `pretty`) |
| `TZ` | No | `UTC` | Timezone for timestamps |
| `API_DOCS_ENABLED` | No | unset (off) | Mounts `/api-docs` (Swagger UI, `/api-docs/openapi.json`, `/api-docs/openapi.yaml`, `/api-docs/health`) only when exactly `true`; unset, empty or any other value leaves it unmounted (404) and the spec file unread. **When on, the full API spec is readable without authentication** by anyone who can reach the API server. Config symbol: `server.apiDocsEnabled` (`ConfigSchema` in `packages/common/src/config/config.schema.ts`, read in `config.loader.ts`). The config-file key `server.apiDocsEnabled` must be a JSON boolean; a non-boolean value (for example the string `"true"`) is ignored with a warning that names only the key (`ConfigurationLoader.fileApiDocsEnabled`), leaves docs off and does not fail `loadConfig()`. Not set in any shipped compose file, manifest or config template (HAP-900). |

**Example:**

```bash
NODE_ENV=production
API_PORT=3000
LOG_LEVEL=info
LOG_FORMAT=json
TZ=UTC
```

## Neo4j Configuration

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `NEO4J_URI` | Yes | - | Neo4j connection URI (`bolt://hostname:7687`). The schemes `bolt+s://`, `bolt+ssc://`, `neo4j+s://` and `neo4j+ssc://` select TLS from the URL (`+s` verifies the certificate chain, `+ssc` accepts any certificate: no chain or hostname check, the driver sets `TRUST_ALL_CERTIFICATES`, so it is not for production, and the client logs a warning that certificate verification is disabled; an explicit `NEO4J_SSL_TRUST_STRATEGY` other than `TRUST_ALL_CERTIFICATES` next to a `+ssc` URI refuses to start); the client then sets neither encryption nor trust itself, so `NEO4J_ENCRYPTED`, `NEO4J_SSL_ENABLED`, `NEO4J_ENCRYPTION` and `NEO4J_SSL_TRUST_STRATEGY` do not change the connection (a malformed toggle still refuses to start) |
| `NEO4J_USERNAME` | Yes | `neo4j` | Neo4j username |
| `NEO4J_PASSWORD` | Yes | - | Neo4j password (use secrets management) |
| `NEO4J_DATABASE` | No | `neo4j` | Database name |
| `NEO4J_MAX_CONNECTION_POOL_SIZE` | No | `50` | Maximum connection pool size |
| `NEO4J_ACQUISITION_TIMEOUT` | No | `60000` | Connection acquisition timeout (ms) |
| `NEO4J_MAX_TRANSACTION_RETRY_TIME` | No | `30000` | Max transaction retry time (ms) |
| `NEO4J_ENCRYPTED` | No | `false` | Alias of `NEO4J_SSL_ENABLED` and `NEO4J_ENCRYPTION`: any of the three set to the exact string `true` turns TLS on for a plain `bolt://` or `neo4j://` URI (`packages/database/src/neo4j/client.ts`); any value other than exactly `true` or `false` (`TRUE`, `True`, `1`, `yes`, a value with surrounding whitespace) refuses to start: the client throws `<VARIABLE> must be true or false when set` before it builds a driver, whatever the URI scheme. `false` is accepted and leaves it off; unset and empty count as unset and also leave it off. With none set the connection is plaintext Bolt and the API only logs the warning `Neo4j client initialized WITHOUT encryption (development mode)`; it does not refuse to start. Not used with a `+s` or `+ssc` URI (the scheme carries encryption and trust), but the value is still validated. Docker Compose: the bundled Neo4j server only speaks TLS when `NEO4J_SSL_ENABLED=true` is set for it (with `NEO4J_BOLT_TLS_LEVEL` as needed, and a certificate in `./ssl/neo4j`); setting only `NEO4J_ENCRYPTED` or `NEO4J_ENCRYPTION` to `true` turns client TLS on against a server with TLS off, and the API cannot connect |
| `NEO4J_SSL_ENABLED` | No | `false` | See `NEO4J_ENCRYPTED` |
| `NEO4J_ENCRYPTION` | No | `false` | See `NEO4J_ENCRYPTED` |
| `NEO4J_SSL_TRUST_STRATEGY` | No | `TRUST_SYSTEM_CA_SIGNED_CERTIFICATES` | Certificate trust when TLS is turned on by the variables above: the server certificate must be signed by a CA in the system trust store. The other value the driver takes is `TRUST_ALL_CERTIFICATES`, which disables certificate verification: not for production. The value is validated at startup under every URI scheme: only `TRUST_SYSTEM_CA_SIGNED_CERTIFICATES` and `TRUST_ALL_CERTIFICATES` are accepted (case-sensitive, no trimming; unset and empty count as unset), and anything else refuses to start with a fixed message that never echoes the value. It has no effect on the connection with a `+s` or `+ssc` URI; with a `+ssc` URI only `TRUST_ALL_CERTIFICATES` is accepted and any other value refuses to start |

**Example:**

```bash
NEO4J_URI=bolt://neo4j.internal:7687
NEO4J_USERNAME=neo4j
NEO4J_PASSWORD=${NEO4J_PASSWORD}  # From secrets
NEO4J_DATABASE=neo4j
NEO4J_MAX_CONNECTION_POOL_SIZE=100
NEO4J_ENCRYPTED=true
```

## PostgreSQL Configuration

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `POSTGRES_HOST` | Yes | `localhost` | PostgreSQL hostname |
| `POSTGRES_PORT` | No | `5433` | PostgreSQL port (Docker default: 5433) |
| `POSTGRES_DB` | Yes | `cmdb_datamart` | Database name |
| `POSTGRES_USER` | Yes | - | PostgreSQL username |
| `POSTGRES_PASSWORD` | Yes | - | PostgreSQL password (use secrets management) |
| `POSTGRES_MAX_CONNECTIONS` | No | `20` | Maximum connection pool size |
| `POSTGRES_IDLE_TIMEOUT` | No | `30000` | Idle connection timeout (ms) |
| `POSTGRES_CONNECTION_TIMEOUT` | No | `5000` | Connection timeout (ms) |
| `POSTGRES_SSL_MODE` | Yes in production | unset (cleartext) | `disable` (aliases `off` and `false`), `require` (TLS, certificate not verified), `prefer` (same as `require`; no cleartext fallback), or `verify-full` (certificate chain and host name). Any other value refuses to start. With `NODE_ENV=production` and a non-local host, setting neither `POSTGRES_SSL_MODE` nor `POSTGRES_SSL_ENABLED` refuses to start. Outside production, or in production for a local host (loopback or a Unix socket), an unset mode connects in cleartext and logs one `error` line that says whether the host is local or non-local (never the host itself). |
| `POSTGRES_SSL_ENABLED` | No | - | Used only when `POSTGRES_SSL_MODE` is unset: `on` (= `require`), or any other value taken as the mode itself (`off`, `false`, `disable`, `require`, `prefer`, `verify-full`); an unsupported value such as `true` refuses to start. The shipped compose always sets `POSTGRES_SSL_MODE` for the api-server, so there it only drives the postgres server's `-c ssl=` flag |
| `POSTGRES_SSL_CA_FILE` | No | Node.js trust store | Path to the CA bundle that `verify-full` trusts. Under `verify-full`, a set-but-empty or whitespace-only value, an unreadable file or an empty file refuses to start (the read error names only the variable and the error code, never the path); unset the variable to use the Node.js trust store. Under any other mode (or an unset mode) a non-empty value refuses to start, because the CA would be ignored and the connection left unverified |
| `REQUIRE_NON_SUPERUSER_DB` | No | `false` (log only); `true` in `deploy/build01-staging.compose.yml` | Startup check of the API's PostgreSQL login. Only the string `true` (case-insensitive, surrounding whitespace ignored) enforces; `1`, `yes`, empty and unset do not. Enforcing makes the API exit non-zero before it listens when the login is privileged (see below), and also when the probe cannot run (fail closed). Off, the same check logs one `error` line for a privileged login and the API starts. |

`POSTGRES_SSL_CA_FILE` only takes effect in a process that receives it. The shipped `infrastructure/docker/docker-compose.yml` does not forward it to the api-server or mount a CA, so `verify-full` needs the additions described in [Production Configuration](../deployment/PRODUCTION_CONFIGURATION.md).

`REQUIRE_NON_SUPERUSER_DB` counts the login as privileged when any of these eight flags is set (the probe runs one read-only query as the API's own login):

- `rolsuper`: the role is a superuser.
- `rolbypassrls`: the role has `BYPASSRLS`.
- `session_user_privileged`: the session login (before any `SET ROLE`) is a superuser or has `BYPASSRLS`.
- `can_set_privileged_role`: the role or the session login is a member of another superuser or `BYPASSRLS` role, so it can `SET ROLE` to it.
- `session_authorization_masked`: a superuser login used `SET SESSION AUTHORIZATION` to look like another role. Detected on PostgreSQL 16 and later only; always false below 16.
- `dangerous_builtin_role_member`: the role or the session login is a member of `pg_execute_server_program`, `pg_write_server_files`, `pg_read_server_files`, `pg_read_all_data` or `pg_write_all_data`.
- `createrole_escalation`: PostgreSQL 15 or older only: a member of a `CREATEROLE` role, which can grant itself any role.
- `replication_escalation`: a member of a role with `REPLICATION`.

The shipped `infrastructure/docker/docker-compose.yml` does not forward `REQUIRE_NON_SUPERUSER_DB` and logs the API in as `POSTGRES_USER=cmdb_user`, the bootstrap superuser, so setting it in `.env` alone does nothing there (the Build01 staging compose, `deploy/build01-staging.compose.yml`, defaults it to `true`; its rollback to `cmdb_user` sets it to `false` together with `POSTGRES_APP_USER=cmdb_user`), and forwarding it with the shipped `cmdb_user` would make the API refuse to start. Use it only with a dedicated non-privileged login, such as the `cmdb_app` role of `deploy/build01-staging.compose.yml`; see `deploy/BUILD01-STAGING.md` for the role creation, migration order and rollback.

**Example:**

```bash
POSTGRES_HOST=postgresql.internal
POSTGRES_PORT=5433
POSTGRES_DB=cmdb_datamart
POSTGRES_USER=cmdb_user
POSTGRES_PASSWORD=${POSTGRES_PASSWORD}  # From secrets
POSTGRES_MAX_CONNECTIONS=50
POSTGRES_SSL_MODE=verify-full
POSTGRES_SSL_CA_FILE=/certs/ca.crt
```

## Redis Configuration

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `REDIS_HOST` | Yes | `localhost` | Redis hostname |
| `REDIS_PORT` | No | `6379` | Redis port |
| `REDIS_PASSWORD` | No | - | Redis password (if authentication enabled) |
| `REDIS_DB` | No | `0` | Redis database number |
| `REDIS_MAX_RETRIES` | No | `3` | Maximum connection retry attempts |
| `REDIS_RETRY_DELAY` | No | `1000` | Delay between retries (ms) |
| `REDIS_TLS` | No | `false` | Enable TLS |

**Example:**

```bash
REDIS_HOST=redis.internal
REDIS_PORT=6379
REDIS_PASSWORD=${REDIS_PASSWORD}  # From secrets
REDIS_DB=0
REDIS_MAX_RETRIES=5
REDIS_TLS=true
```

## Queue Configuration (BullMQ)

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `QUEUE_CONCURRENCY` | No | `5` | Number of concurrent workers per queue |
| `QUEUE_MAX_JOBS_PER_WORKER` | No | `1` | Max jobs per worker |
| `QUEUE_JOB_TIMEOUT` | No | `300000` | Job timeout (ms) - 5 minutes |
| `QUEUE_RETRY_ATTEMPTS` | No | `3` | Number of retry attempts for failed jobs |
| `QUEUE_RETRY_DELAY` | No | `2000` | Delay between retries (ms) |
| `QUEUE_BACKOFF_TYPE` | No | `exponential` | Backoff strategy (`exponential`, `fixed`) |
| `QUEUE_REMOVE_ON_COMPLETE` | No | `100` | Keep last N completed jobs |
| `QUEUE_REMOVE_ON_FAIL` | No | `1000` | Keep last N failed jobs |

**Example:**

```bash
QUEUE_CONCURRENCY=10
QUEUE_JOB_TIMEOUT=600000  # 10 minutes
QUEUE_RETRY_ATTEMPTS=5
QUEUE_RETRY_DELAY=5000
QUEUE_BACKOFF_TYPE=exponential
```

## Discovery Engine Configuration

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `DISCOVERY_ENABLED` | No | `true` | Enable/disable discovery engine |
| `DISCOVERY_SCHEDULER_ENABLED` | No | `false` | Arms scheduled discovery (`DiscoveryScheduler` + `SchedulerSyncService`) at API server startup and `worker start discovery --schedulers`. Only the exact string `true` enables. Enable only once discovery execution is switched on; until then, scheduled jobs are drained and discarded |
| `DISCOVERY_EXECUTION_ENABLED` | No | `false` | Only the exact string `true` lets discovery definition run and schedule enable pass admission; otherwise 409 `DISCOVERY_DISABLED`. Execution itself is not available until the journaled cutover: a request that passes every check still answers 503 |
| `DISCOVERY_EXCLUDED_CIDRS` | For run and enable | unset | Comma-separated IP addresses and CIDRs that discovery must never touch. Unset, empty or any bad entry makes the whole list invalid: run and schedule enable answer 409 `EXCLUSIONS_UNCONFIGURED`. While the list is valid, creating or updating a definition with a target in it is a 400 |
| `DISCOVERY_CONCURRENCY` | No | `5` | Concurrent discovery jobs |
| `DISCOVERY_INTERVAL` | No | `3600000` | Discovery interval (ms) - 1 hour |
| `DISCOVERY_TIMEOUT` | No | `1800000` | Discovery job timeout (ms) - 30 minutes |
| `DISCOVERY_BATCH_SIZE` | No | `100` | Batch size for CI creation |
| `DISCOVERY_PROVIDERS` | No | `aws,azure,gcp` | Comma-separated list of enabled providers |

**Example:**

```bash
DISCOVERY_ENABLED=true
DISCOVERY_CONCURRENCY=10
DISCOVERY_INTERVAL=1800000  # 30 minutes
DISCOVERY_TIMEOUT=3600000   # 1 hour
DISCOVERY_BATCH_SIZE=500
DISCOVERY_PROVIDERS=aws,azure,gcp,ssh
```

## ETL Configuration

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `ETL_ENABLED` | No | `true` | Enable/disable ETL processor |
| `ETL_SYNC_INTERVAL` | No | `300000` | ETL sync interval (ms) - 5 minutes |
| `ETL_BATCH_SIZE` | No | `1000` | Number of CIs to process per batch |
| `ETL_CONCURRENCY` | No | `3` | Concurrent ETL jobs |
| `ETL_TIMEOUT` | No | `600000` | ETL job timeout (ms) - 10 minutes |
| `ETL_FULL_SYNC_SCHEDULE` | No | `0 2 * * *` | Cron expression for full sync (2 AM daily) |

**Example:**

```bash
ETL_ENABLED=true
ETL_SYNC_INTERVAL=600000    # 10 minutes
ETL_BATCH_SIZE=2000
ETL_CONCURRENCY=5
ETL_FULL_SYNC_SCHEDULE="0 3 * * *"  # 3 AM daily
```

## Authentication & Security

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `JWT_SECRET` | Yes | - | Secret key for JWT token signing (use secrets management) |
| `JWT_ACCESS_TOKEN_EXPIRES_IN` | No | `15m` | Access token lifetime, a number plus one unit `s`, `m`, `h` or `d` (`15m`, `1h`); a bare number such as `3600` is rejected by `JwtService.getTokenExpiresIn`. Config key `auth.jwt.accessTokenExpiresIn` in `packages/common/src/config/config.loader.ts`. The web UI renews it from the refresh cookie before it expires |
| `JWT_REFRESH_TOKEN_EXPIRES_IN` | No | `7d` | Refresh token lifetime (`auth.jwt.refreshTokenExpiresIn`); the refresh token travels only in the `__Secure-cmdb_rt` cookie, and `POST /api/v1/auth/refresh` refuses a session more than 7 days past its login whatever this is set to ([Authentication](/api/authentication#refresh-token)) |
| `API_KEY_HEADER_NAME` | No | `X-API-Key` | Name of the request header that carries an API key (`auth.apiKeys.headerName`; `packages/common/src/config/config.loader.ts:338`) |
| `API_KEYS_ENABLED` | No | `true` | API-key kill switch (`auth.apiKeys.enabled`; `config.loader.ts:59-70`, `:337`). Accepts `true` or `false`, case-insensitive, surrounding spaces ignored; unset or blank falls through to the config-file value, then to `true`. Any other value makes the API server fail at startup with an error that names `API_KEYS_ENABLED` and never echoes the value (intended: this is a security switch, so a typo must not silently leave keys on or off). `false` turns API-key authentication off: the key header is ignored, so a key-only request gets the same `401` as a request with no credentials, and `POST /api/v1/auth/api-key` is refused with `403`. The switch does not revoke anything: keys minted before it was turned off authenticate again after it is turned back on unless they were revoked. Read at startup, so a change needs a restart. Details and the re-enable check: [API key kill switch](/api/authentication#api-key-kill-switch) |
| `SESSION_SECRET` | No | - | Session secret for cookie-based auth |
| `RATE_LIMIT_REST_MAX` | No | `1000` | `POST /api/v1/auth/refresh` only (per client address, `rateLimit.endpoints.rest`); `0` mounts no limiter. Window: `RATE_LIMIT_REST_WINDOW_MS` (default `3600000`). The login and password-change variables are under [Proxy Trust & Login Rate Limiting](#proxy-trust-login-rate-limiting) |
| `BCRYPT_ROUNDS` | No | `12` | Bcrypt cost, an integer 10-15 (`auth.bcrypt.rounds`); the one cost of the login dummy hash, every password create or change, and the operator scripts `rotate-user-password` and `seed-tenant-fixture` (which read only this variable, not the config file; `CMDB_ROTATE_BCRYPT_ROUNDS` is refused). A successful login rewrites a stored hash at another cost to this one, keeping sessions and API keys. Only `$2a$`/`$2b$` hashes of cost 04-30 are compared as stored; any other shape fails login at the cost of one dummy compare |

API keys are created per user through `POST /api/v1/auth/api-key`; there is no static `API_KEY` variable and no code reads one. `CMDB_API_KEY` is the CLI and agent client credential, not a server setting.

**Example:**

```bash
JWT_SECRET=${JWT_SECRET}  # From secrets - minimum 32 characters
JWT_ACCESS_TOKEN_EXPIRES_IN=30m  # access token lifetime (default 15m)
RATE_LIMIT_AUTH_MAX=20    # login and password change, per client address
RATE_LIMIT_REST_MAX=1000  # POST /api/v1/auth/refresh only
BCRYPT_ROUNDS=12
```

## Proxy Trust & Login Rate Limiting

Every rate-limit key uses the client address Express derives as `req.ip`. Which `X-Forwarded-For` hops count is
set only by `TRUST_PROXY` (config file: `server.trustProxy`); a raw `X-Forwarded-For` or `X-Real-IP` header is
never read.

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `TRUST_PROXY` | Behind a proxy | unset (trust none) | Express `trust proxy`: a hop count `N` (the `N` proxies nearest the API that append `X-Forwarded-For`) or a comma list of trusted proxy IP/CIDR/`loopback`/`linklocal`/`uniquelocal`. Unset, empty, `0` or `false` trusts none: `X-Forwarded-For` is ignored and every client behind a proxy shares the proxy's bucket. `true` and invalid values are logged and treated as unset. |
| `RATE_LIMIT_AUTH_MAX` | No | `20` | `POST /api/v1/auth/login` (and `PUT /auth/password`) per client address |
| `RATE_LIMIT_AUTH_WINDOW_MS` | No | `3600000` | Window of the per-client login limit (1 hour) |
| `RATE_LIMIT_AUTH_ACCOUNT_MAX` | No | `5` | Login per account (trimmed, lowercased username) + client address; also password changes per user |
| `RATE_LIMIT_AUTH_ACCOUNT_WINDOW_MS` | No | `900000` | Window of the per-account+client limit (15 minutes) |
| `RATE_LIMIT_AUTH_ACCOUNT_GLOBAL_MAX` | No | `20` | Login per account across all client addresses; `0` turns it off |
| `RATE_LIMIT_AUTH_ACCOUNT_GLOBAL_WINDOW_MS` | No | `900000` | Window of the per-account limit (15 minutes) |
| `RATE_LIMIT_AGENT_HEARTBEAT_MAX` | No | `600` | `POST /agents/heartbeat` per verified user across all of its keys and addresses; only admitted heartbeats count; `0` = no limiter. 600 per hour is about 10 agents per user at a 60 s interval |
| `RATE_LIMIT_AGENT_HEARTBEAT_WINDOW_MS` | No | `3600000` | Window of the heartbeat limit (1 hour) |

**Docker:** `infrastructure/docker/docker-compose.yml` and `deploy/build01-staging.compose.yml` forward every `RATE_LIMIT_*` variable that `config.schema.ts` (`rateLimit`) defines to `api-server` as `RATE_LIMIT_X=${RATE_LIMIT_X:-<schema default>}`. Set the value in the host repository-root `.env`, then recreate the container with that whole file loaded, as `./deploy.sh` does, so `JWT_SECRET` and the other required variables are set too (`( set -a; . ./.env; set +a; docker compose -f infrastructure/docker/docker-compose.yml up -d --force-recreate api-server )`, whose subshell leaves no `.env` secret exported in your shell, or `docker compose --env-file .env -f ...`); `docker restart` keeps the old environment, and a `.env` inside the image is not read (`.dockerignore`: `**/.env*`). `RATE_LIMIT_BYPASS_SECRET` is optional (empty = bypass off); `ConfigurationLoader` (`usableBypassSecret`) trims surrounding whitespace, including a CRLF `.env`'s trailing CR, then turns the bypass off with one WARN for a value under 32 characters or a placeholder the repo shipped. `RateLimitMiddleware.checkBypass` compares SHA-256 digests of the header and the secret with `crypto.timingSafeEqual`.

**Deployed value:** the shipped nginx (`web-ui/nginx.conf`, `infrastructure/docker/nginx.conf`) and ingress-nginx
append the connecting address (`$remote_addr`) to `X-Forwarded-For`, so with nginx as the only proxy in front of the
API set `TRUST_PROXY=1` (docker-compose, Kubernetes manifest and the production config template do). Add 1
for each further L7 proxy that appends to or sets `X-Forwarded-For` before nginx: the build01 staging stack runs
tailscale serve in front of nginx and uses `TRUST_PROXY=2` (`deploy/build01-staging.compose.yml`,
`HAPPYCMDB_TRUST_PROXY`; the staging config template sets 2 to match). Callers that reach the API port directly, bypassing nginx, can forge that hop: do not
expose it.

**Login limiter keys and failures:** a login is refused with `429` once any of its three buckets is spent (client,
account+client, account across clients). The account-wide bucket means that many attempts from anywhere refuse
that account's logins until the window passes, the real user's included. When the limiter store (Redis) fails,
login and password change fail closed with a fixed `503` (`Cache-Control: no-store`) before any credential check;
the refresh limiter fails open. Store errors are logged by error class and code only.

## TLS Key-Exchange Groups (PQC)

Every Node service image runs `node --require ./packages/common/dist/tls-preload.js ...` (HAP-3281, PQC phase C). The preload sets `tls.DEFAULT_ECDH_CURVE`, which `https`, axios, `pg`, `ioredis`, `neo4j-driver` and global `fetch` inherit. Without it Node's OpenSSL offers its stock group list, which has no `MLKEM1024`, so a MLKEM1024-only peer fails the handshake.

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `TLS_GROUPS` | No | `*MLKEM1024:*X25519MLKEM768:*X25519:P-256:P-384` | Colon-separated key-exchange groups, preference order. A leading `*` also sends that group's key share in the first ClientHello. Empty means the default. A list the runtime's OpenSSL cannot use stops the process at start-up |

The default keeps the classical fallbacks (X25519, P-256, P-384) because these services also call third-party APIs: NIST-curve-only (FIPS) servers and TLS 1.2 servers with an ECDSA certificate need P-256 or P-384. The three `*`-marked groups are the ones a server is likely to pick, so those handshakes need no HelloRetryRequest round trip; a P-256/P-384-only server costs one. A client or server whose both ends are ours should pass `ecdhCurve: 'MLKEM1024'` explicitly instead of relying on the process default.

The web proxy (`infrastructure/docker/nginx.conf`) sets `ssl_ecdh_curve MLKEM1024:X25519MLKEM768:X25519:P-256:P-384;` and puts AES-256 suites first. It needs an nginx image whose OpenSSL is 3.5 or newer (`Dockerfile.web` uses `nginx:1.29-alpine`). To probe a running proxy:

```bash
openssl s_client -connect <host>:443 -tls1_3 -groups MLKEM1024   # "Negotiated TLS1.3 group: MLKEM1024"
openssl s_client -connect <host>:443 -tls1_3 -groups X25519      # classical client still completes
openssl s_client -connect <host>:443 -tls1_3 -groups P-256       # NIST-only (FIPS) client still completes
```

The local `openssl` must be 3.5 or newer. `infrastructure/docker/test-nginx-pqc-groups.sh` runs the same probe inside the nginx image and is a CI gate.

## Monitoring & Telemetry

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `PROMETHEUS_ENABLED` | No | `true` | Enable Prometheus metrics endpoint |
| `PROMETHEUS_PORT` | No | `9090` | Prometheus metrics port |
| `GRAFANA_ENABLED` | No | `true` | Enable Grafana integration |
| `JAEGER_ENABLED` | No | `false` | Enable Jaeger distributed tracing |
| `JAEGER_AGENT_HOST` | No | `localhost` | Jaeger agent hostname |
| `JAEGER_AGENT_PORT` | No | `6831` | Jaeger agent port |
| `METRICS_INTERVAL` | No | `10000` | Metrics collection interval (ms) |
| `HEALTH_CHECK_INTERVAL` | No | `30000` | Health check interval (ms) |

**Example:**

```bash
PROMETHEUS_ENABLED=true
PROMETHEUS_PORT=9090
GRAFANA_ENABLED=true
JAEGER_ENABLED=true
JAEGER_AGENT_HOST=jaeger.internal
METRICS_INTERVAL=15000
```

---

## Legacy v1.0 Configuration (Deprecated)

::: warning DEPRECATED
The following sections are for HappyCMDB v1.0 only and are **deprecated** in v2.0.

**v2.0 uses a unified credential system** stored in PostgreSQL. Do NOT use environment variables for connector credentials. See [Credentials Management](/components/credentials) for v2.0 configuration.
:::

## AWS Configuration (v1.0 Only - DEPRECATED)

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `AWS_REGION` | Yes | `us-east-1` | Default AWS region |
| `AWS_ACCESS_KEY_ID` | Yes* | - | AWS access key (*or use IAM role) |
| `AWS_SECRET_ACCESS_KEY` | Yes* | - | AWS secret key (*or use IAM role) |
| `AWS_SESSION_TOKEN` | No | - | AWS session token (for temporary credentials) |
| `AWS_DISCOVERY_REGIONS` | No | `all` | Comma-separated regions or `all` |
| `AWS_DISCOVERY_SERVICES` | No | `all` | Comma-separated services or `all` |
| `AWS_MAX_RETRIES` | No | `3` | Max API retry attempts |
| `AWS_TIMEOUT` | No | `30000` | API timeout (ms) |

**Example:**

```bash
AWS_REGION=us-east-1
AWS_ACCESS_KEY_ID=${AWS_ACCESS_KEY_ID}  # From secrets or IAM role
AWS_SECRET_ACCESS_KEY=${AWS_SECRET_ACCESS_KEY}  # From secrets or IAM role
AWS_DISCOVERY_REGIONS=us-east-1,us-west-2,eu-west-1
AWS_DISCOVERY_SERVICES=ec2,rds,s3,lambda,ecs
AWS_MAX_RETRIES=5
```

## Azure Configuration (v1.0 Only - DEPRECATED)

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `AZURE_SUBSCRIPTION_ID` | Yes | - | Azure subscription ID |
| `AZURE_TENANT_ID` | Yes | - | Azure tenant ID |
| `AZURE_CLIENT_ID` | Yes | - | Service principal client ID |
| `AZURE_CLIENT_SECRET` | Yes | - | Service principal client secret |
| `AZURE_DISCOVERY_RESOURCE_GROUPS` | No | `all` | Comma-separated resource groups or `all` |
| `AZURE_DISCOVERY_REGIONS` | No | `all` | Comma-separated regions or `all` |

**Example:**

```bash
AZURE_SUBSCRIPTION_ID=${AZURE_SUBSCRIPTION_ID}
AZURE_TENANT_ID=${AZURE_TENANT_ID}
AZURE_CLIENT_ID=${AZURE_CLIENT_ID}
AZURE_CLIENT_SECRET=${AZURE_CLIENT_SECRET}
AZURE_DISCOVERY_RESOURCE_GROUPS=production-rg,staging-rg
AZURE_DISCOVERY_REGIONS=eastus,westus2,westeurope
```

## GCP Configuration (v1.0 Only - DEPRECATED)

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `GCP_PROJECT_ID` | Yes | - | GCP project ID |
| `GCP_CREDENTIALS_JSON` | No | - | Path to service account JSON file |
| `GOOGLE_APPLICATION_CREDENTIALS` | No | - | Path to service account JSON (alternative) |
| `GCP_DISCOVERY_ZONES` | No | `all` | Comma-separated zones or `all` |
| `GCP_DISCOVERY_REGIONS` | No | `all` | Comma-separated regions or `all` |

**Example:**

```bash
GCP_PROJECT_ID=my-project-123
GOOGLE_APPLICATION_CREDENTIALS=/secrets/gcp-service-account.json
GCP_DISCOVERY_ZONES=us-central1-a,us-central1-b,europe-west1-b
```

## Performance Tuning

### High-Traffic Configuration

```bash
# API Server
API_PORT=3000
CLUSTER_WORKERS=4  # Number of Node.js cluster workers

# Databases
NEO4J_MAX_CONNECTION_POOL_SIZE=200
POSTGRES_MAX_CONNECTIONS=100

# Queue
QUEUE_CONCURRENCY=20
QUEUE_MAX_JOBS_PER_WORKER=3

# Discovery
DISCOVERY_CONCURRENCY=20
DISCOVERY_BATCH_SIZE=1000

# ETL
ETL_BATCH_SIZE=5000
ETL_CONCURRENCY=10

# Caching
REDIS_MAX_MEMORY=8gb
REDIS_EVICTION_POLICY=allkeys-lru
```

### Low-Resource Configuration

```bash
# API Server
CLUSTER_WORKERS=1

# Databases
NEO4J_MAX_CONNECTION_POOL_SIZE=10
POSTGRES_MAX_CONNECTIONS=10

# Queue
QUEUE_CONCURRENCY=2

# Discovery
DISCOVERY_CONCURRENCY=2
DISCOVERY_BATCH_SIZE=100

# ETL
ETL_BATCH_SIZE=500
ETL_CONCURRENCY=1
```

## Secrets Management

### Development (.env file)

```bash
# .env.development (DO NOT COMMIT)
NEO4J_PASSWORD=dev-password
POSTGRES_PASSWORD=dev-password
REDIS_PASSWORD=dev-password
JWT_SECRET=dev-jwt-secret-min-32-chars-long
```

### Production (Kubernetes Secrets)

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: cmdb-secrets
  namespace: cmdb
type: Opaque
stringData:
  neo4j-password: <secure-password>
  postgres-password: <secure-password>
  redis-password: <secure-password>
  jwt-secret: <secure-secret-min-32-chars>
  aws-access-key-id: <aws-key>
  aws-secret-access-key: <aws-secret>
  azure-client-secret: <azure-secret>
```

**Reference in Deployment:**

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: api-server
spec:
  template:
    spec:
      containers:
      - name: api-server
        env:
        - name: NEO4J_PASSWORD
          valueFrom:
            secretKeyRef:
              name: cmdb-secrets
              key: neo4j-password
        - name: JWT_SECRET
          valueFrom:
            secretKeyRef:
              name: cmdb-secrets
              key: jwt-secret
```

## See Also

- [Configuration Guide](/guides/configuration)
- [Security Best Practices](/guides/security)
- [Deployment Guide](/deployment/overview)
- [Troubleshooting](/operations/troubleshooting)
