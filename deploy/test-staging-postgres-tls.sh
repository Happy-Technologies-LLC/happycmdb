#!/usr/bin/env bash
# Disposable CI-only proof of the staging PostgreSQL TLS switch (HAP-3751); never point this at a staging Compose project or volume.
# Automates the manual "TLS live proof" of deploy/BUILD01-STAGING.md with a throwaway CA, in a Compose project named after the run.
set -euo pipefail

cd "$(dirname "$0")/.."
export POSTGRES_PASSWORD=test-ci-disposable-password
export POSTGRES_APP_PASSWORD=test-ci-disposable-app-login-password-0123456789
export NEO4J_PASSWORD=test-ci-disposable-password
export JWT_SECRET=test-ci-disposable-jwt-secret-0123456789abcdef
export JWT_ISSUER=test-ci-disposable-issuer
export JWT_AUDIENCE=test-ci-disposable-audience
export ENCRYPTION_KEY=test-ci-disposable-encryption-key-0123456789
export AUDIT_CHAIN_KEY=test-ci-disposable-audit-chain-key
export STAGING_PUBLIC_URL=https://ci.invalid
export COMPOSE_PROJECT_NAME="stg-tls-ci-${GITHUB_RUN_ID:?CI only}-${GITHUB_RUN_ATTEMPT:?CI only}"
# Unconditional: an inherited IMAGE_TAG must never let the build retag an image the real staging deploy uses.
export IMAGE_TAG="$COMPOSE_PROJECT_NAME"

compose() { docker compose -f deploy/build01-staging.compose.yml "$@"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

# First port from $1 up that nothing listens on (the connect attempt is the probe: no lsof/ss dependency).
free_port() {
  local port
  for ((port = $1; port < $1 + 200; port++)); do
    if ! (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then echo "$port"; return 0; fi
  done
  return 1
}
HAPPYCMDB_API_PORT=$(free_port 19100) || fail 'no free port for the api-server'
HAPPYCMDB_WEB_PORT=$(free_port 19300) || fail 'no free port for the web-ui'
export HAPPYCMDB_API_PORT HAPPYCMDB_WEB_PORT

# The directory holds the CA key, the server key and the certificates; it never leaves this job and is removed on every exit.
tls_dir=$(mktemp -d "${TMPDIR:-/tmp}/stg-tls-ci.XXXXXX")

remove_tls_dir() {
  # server.key is owned by uid 70 (sudo chown below). Removing a file needs only write access to its directory, which this user
  # has, but sudo is tried first and a one-off container (chown, then rm) is the last resort.
  [ -d "$tls_dir" ] || return 0
  sudo -n rm -rf "$tls_dir" 2>/dev/null || rm -rf "$tls_dir" 2>/dev/null || true
  [ ! -d "$tls_dir" ] || docker run --rm --entrypoint sh -v "$tls_dir:/hostdir" timescale/timescaledb:2.13.0-pg16 \
    -c 'chown -R 0:0 /hostdir && rm -rf /hostdir/* /hostdir/.[!.]*' || true
  rm -rf "$tls_dir"
}

# One function for every exit: success, a failed assertion (set -e or fail), and an interrupt (the INT/TERM traps exit through it).
cleanup() {
  local status=$? cleanup_status=0
  trap '' INT TERM # a second signal must not cut the teardown short
  compose --profile migrate down -v --remove-orphans || cleanup_status=1
  # Best effort: only this run's scoped tag, absent when the build was never reached.
  docker image rm "staging-happycmdb/api-server:${IMAGE_TAG}" >/dev/null 2>&1 || true
  remove_tls_dir || cleanup_status=1
  if [ "$status" -eq 0 ] && [ "$cleanup_status" -ne 0 ]; then exit "$cleanup_status"; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Throwaway CA, server certificate (SAN postgres: the service name the clients dial, which verify-full checks) and a second,
# unrelated CA for the refusal check. Layout and modes as in deploy/BUILD01-STAGING.md.
mkdir "$tls_dir/ca"
chmod 0755 "$tls_dir" "$tls_dir/ca"
openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=throwaway-ca -days 2 -keyout "$tls_dir/ca-key.pem" -out "$tls_dir/ca/ca.crt"
openssl req -newkey rsa:2048 -nodes -subj /CN=postgres -keyout "$tls_dir/server.key" -out "$tls_dir/server.csr"
printf 'subjectAltName=DNS:postgres\n' > "$tls_dir/san.cnf"
# -CAserial keeps the serial file out of ca/: that directory is what the clients mount, and it must hold only ca.crt.
openssl x509 -req -in "$tls_dir/server.csr" -CA "$tls_dir/ca/ca.crt" -CAkey "$tls_dir/ca-key.pem" -CAserial "$tls_dir/ca.srl" -CAcreateserial \
  -days 2 -extfile "$tls_dir/san.cnf" -out "$tls_dir/server.crt"
openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=wrong-ca -days 2 -keyout "$tls_dir/wrong-ca-key.pem" -out "$tls_dir/wrong-ca.crt"
chmod 0644 "$tls_dir/server.crt" "$tls_dir/ca/ca.crt" "$tls_dir/wrong-ca.crt"
chmod 0600 "$tls_dir/server.key"
# PostgreSQL refuses a key owned by anyone but the server user (uid 70 in the timescaledb image) or root.
sudo -n chown 70:70 "$tls_dir/server.key" 2>/dev/null \
  || docker run --rm --entrypoint chown -v "$tls_dir:/hostdir" timescale/timescaledb:2.13.0-pg16 70:70 /hostdir/server.key \
  || fail 'cannot chown server.key to uid 70'

export POSTGRES_TLS_DIR="$tls_dir"
export POSTGRES_SSL=on
export POSTGRES_SSL_MODE=verify-full
export POSTGRES_SSL_CA_FILE=/tls/ca.crt

# 1. PostgreSQL boots under ssl=on with the server certificate and key.
compose up -d --wait postgres || fail 'postgres did not become healthy with ssl=on'
pg_log=$(compose logs --no-color postgres 2>&1) || fail 'cannot read the postgres log'
for pattern in 'could not load server certificate' 'private key'; do
  [[ "$pg_log" != *"$pattern"* ]] || fail "postgres log reports a certificate problem: $pattern"
done
[[ "$pg_log" == *'ready to accept connections'* ]] || fail 'postgres never reported ready to accept connections'
ssl_setting=$(compose exec -T postgres psql -X -A -t -U cmdb_user -d cmdb -c 'SHOW ssl') || fail 'SHOW ssl failed'
[ "$ssl_setting" = on ] || fail "postgres ssl setting is '$ssl_setting', expected on"

# 2. The one-shots connect with verify-full: owner login, then the API login and its password hash, then the migrator.
compose build api-server
compose run --rm app-login || fail 'app-login failed under verify-full'
compose run --rm --no-deps app-login-password || fail 'app-login-password failed under verify-full'
compose run --rm --no-deps migrator || fail 'migrator failed under verify-full'

# 3. The API reaches healthy with TLS on.
compose up -d --no-build --wait --wait-timeout 600 api-server || fail 'api-server did not become healthy with TLS on'

# 4. TLS in use from the api-server container, trusting the mounted CA; refused with an unrelated CA (PROOF_CA).
# Prints the pg_stat_ssl row or `refused: <code>`; nothing secret.
tls_probe='
const { Client } = require("pg"), fs = require("fs"), e = process.env;
const c = new Client({ host: e.POSTGRES_HOST, port: +e.POSTGRES_PORT, database: e.POSTGRES_DB, user: e.POSTGRES_USER,
  password: e.POSTGRES_PASSWORD, ssl: { ca: e.PROOF_CA || fs.readFileSync(e.POSTGRES_SSL_CA_FILE, "utf8") } });
c.connect().then(() => c.query("SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()"))
  .then(r => { console.log(JSON.stringify(r.rows)); return c.end(); })
  .catch(err => { console.log("refused: " + err.code); process.exitCode = 1; });'
mounted_ca_result=$(compose exec -T api-server node -e "$tls_probe") || true
[ "$mounted_ca_result" = '[{"ssl":true}]' ] || fail "pg_stat_ssl with the mounted CA: '$mounted_ca_result', expected [{\"ssl\":true}]"
wrong_ca_result=$(compose exec -T -e PROOF_CA="$(cat "$tls_dir/wrong-ca.crt")" api-server node -e "$tls_probe") || true
case "$wrong_ca_result" in
  'refused: SELF_SIGNED_CERT_IN_CHAIN' | 'refused: UNABLE_TO_VERIFY_LEAF_SIGNATURE') ;;
  *) fail "a connection trusting a wrong CA was not refused for an untrusted chain: '$wrong_ca_result'" ;;
esac

# 5. The API user reads the CA and nothing else: no server.key (or any other file) in the client mount.
api_uid=$(compose exec -T api-server id -u) || fail 'cannot read the api-server uid'
[ "$api_uid" = 1001 ] || fail "api-server runs as uid '$api_uid', expected 1001"
compose exec -T api-server test -r /tls/ca.crt || fail 'api-server cannot read /tls/ca.crt'
tls_listing=$(compose exec -T api-server ls -A /tls) || fail 'cannot list /tls in the api-server'
[ "$tls_listing" = ca.crt ] || fail "/tls in the api-server holds '$tls_listing', expected exactly ca.crt"

echo 'Disposable PostgreSQL TLS proof passed'
