#!/usr/bin/env bash
# HAP-3281 (PQC phase C): behavioral probe of the TLS groups and ciphers in infrastructure/docker/nginx.conf.
#
# Runs the config in the Dockerfile.web nginx image, then, with the OpenSSL s_client from that same image's Alpine
# (same libssl as nginx), asserts:
#   1. the image's OpenSSL is >= 3.5 (`nginx -V`), the precondition for ML-KEM groups;
#   2. `s_client -groups MLKEM1024` completes and negotiates MLKEM1024;
#   3. `-groups X25519MLKEM768` (what browsers offer), `-groups X25519` (classical third-party clients) and
#      `-groups P-256` / `-groups P-384` (NIST-only FIPS clients) still complete, negotiating exactly the group they
#      offered;
#   4. TLS 1.2 still completes (third-party clients), with an AES-256 suite when the client offers both sizes;
#      TLS 1.3 picks TLS_AES_256_GCM_SHA384 when the client offers both sizes;
#   5. negative control: the same config without `ssl_ecdh_curve` refuses a MLKEM1024-only client, so (2) is the
#      directive's doing and not an OpenSSL default.
# Certificate verification is not part of the probe: the certificate is throwaway and s_client does not verify it.
#
# Usage: test-nginx-pqc-groups.sh [path/to/nginx.conf]   (default: the nginx.conf next to this script)
# Needs docker and openssl (to make the throwaway certificate). NGINX_IMAGE overrides the image (default: the
# Dockerfile.web tag). The container needs the Alpine package mirror to install the openssl CLI.
# Exit status: 0 every assertion passed, 1 an assertion failed, 2 setup failed.
set -euo pipefail

conf=$(realpath "${1:-$(dirname "$0")/nginx.conf}")
image=${NGINX_IMAGE:-nginx:1.29-alpine}
run_id="hap3281-$$-$RANDOM"
good="$run_id-good"
nogroups="$run_id-nogroups"
work=$(mktemp -d)

cleanup() {
  docker rm -f "$good" "$nogroups" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

setup_failed() {
  echo "SETUP FAILED: $*" >&2
  docker logs "$good" >&2 2>&1 || true
  exit 2
}

[ -f "$conf" ] || setup_failed "no config at $conf"

# Throwaway TLS material at the paths nginx.conf names (never committed).
mkdir -p "$work/ssl"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=nginx-pqc.invalid' \
  -keyout "$work/ssl/key.pem" -out "$work/ssl/cert.pem" 2>/dev/null || setup_failed "openssl req"
cp "$work/ssl/cert.pem" "$work/ssl/chain.pem"
openssl dhparam -dsaparam -out "$work/ssl/dhparam.pem" 2048 2>/dev/null || setup_failed "openssl dhparam"
# The control config differs from the shipped one by the one directive under test.
grep -v '^[[:space:]]*ssl_ecdh_curve ' "$conf" >"$work/nogroups.conf"
if cmp -s "$conf" "$work/nogroups.conf"; then setup_failed "$conf has no ssl_ecdh_curve directive"; fi
chmod -R a+rX "$work"

start_nginx() { # $1 container name, $2 config file
  docker run -d --name "$1" --add-host api-server:127.0.0.1 \
    -v "$work/ssl:/etc/nginx/ssl:ro" -v "$2:/etc/nginx/conf.d/default.conf:ro" "$image" >/dev/null \
    || setup_failed "start nginx $1"
  for _ in $(seq 1 60); do
    [ "$(docker inspect -f '{{.State.Running}}' "$1")" = true ] || setup_failed "nginx $1 exited"
    # apk add is idempotent; the first iteration installs the CLI, later ones only confirm nginx is listening.
    if docker exec "$1" sh -c 'apk add --no-cache openssl >/dev/null 2>&1; echo | openssl s_client -connect 127.0.0.1:443 >/dev/null 2>&1'; then
      return 0
    fi
    sleep 0.5
  done
  setup_failed "nginx $1 never completed a handshake"
}

start_nginx "$good" "$conf"
start_nginx "$nogroups" "$work/nogroups.conf"

failures=0
fail() { echo "FAIL: $*"; failures=$((failures + 1)); }

# $1 container, rest: s_client arguments. Prints the s_client transcript; never fails the script.
s_client() {
  local c=$1
  shift
  docker exec "$c" sh -c 'echo | openssl s_client -connect 127.0.0.1:443 "$@" 2>&1' sh "$@" || true
}

echo "== 1. OpenSSL in the nginx image"
nginx_v=$(docker exec "$good" nginx -V 2>&1 | grep -i 'built with OpenSSL' || true)
cli_v=$(docker exec "$good" openssl version)
echo "$nginx_v"
echo "$cli_v"
ver=$(sed -n 's/.*built with OpenSSL \([0-9]*\.[0-9]*\).*/\1/p' <<<"$nginx_v" | head -n 1)
if [ -n "$ver" ] && [ "$(printf '%s\n3.5\n' "$ver" | sort -V | head -n 1)" = 3.5 ]; then
  echo "ok: nginx built with OpenSSL $ver (>= 3.5)"
else
  fail "nginx OpenSSL '$ver' is not >= 3.5"
fi

echo "== 2/3. key-exchange groups"
# s_client names a hybrid or ML-KEM group on "Negotiated TLS1.3 group:" and a classical one on "Peer Temp Key:".
for g in MLKEM1024 X25519MLKEM768 X25519 P-256 P-384; do
  out=$(s_client "$good" -tls1_3 -groups "$g")
  case "$g" in
    X25519) pattern='^Peer Temp Key: X25519,' ;;
    # Which spelling s_client prints for a NIST curve varies by OpenSSL release (prime256v1, secp256r1, P-256).
    P-256) pattern='^Peer Temp Key: .*(prime256v1|secp256r1|P-256)' ;;
    P-384) pattern='^Peer Temp Key: .*(secp384r1|P-384)' ;;
    *) pattern="^Negotiated TLS1.3 group: $g\$" ;;
  esac
  if grep -Eq "$pattern" <<<"$out"; then
    echo "ok: -groups $g negotiates $g"
  else
    fail "-groups $g did not negotiate $g"
    printf '%s\n' "$out" | grep -E 'group|Temp Key|error|alert' | head -n 5
  fi
done

echo "== 4. ciphers"
# The client lists AES-128 first, so only the server's own preference can yield AES-256.
out=$(s_client "$good" -tls1_3 -ciphersuites 'TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384')
grep -q 'Cipher is TLS_AES_256_GCM_SHA384\|Cipher    : TLS_AES_256_GCM_SHA384' <<<"$out" \
  && echo "ok: TLS 1.3 picks TLS_AES_256_GCM_SHA384" || fail "TLS 1.3 did not pick TLS_AES_256_GCM_SHA384"
out=$(s_client "$good" -tls1_2 -cipher 'ECDHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384')
grep -q 'ECDHE-RSA-AES256-GCM-SHA384' <<<"$out" \
  && echo "ok: TLS 1.2 completes and prefers ECDHE-RSA-AES256-GCM-SHA384" || fail "TLS 1.2 did not pick the AES-256 suite"

echo "== 5. negative control: no ssl_ecdh_curve"
out=$(s_client "$nogroups" -tls1_3 -groups MLKEM1024)
if grep -q 'Negotiated TLS1.3 group: MLKEM1024' <<<"$out"; then
  fail "the config without ssl_ecdh_curve still negotiated MLKEM1024"
else
  echo "ok: without ssl_ecdh_curve a MLKEM1024-only client is refused"
fi

if [ "$failures" -gt 0 ]; then
  echo "$failures assertion(s) failed" >&2
  exit 1
fi
echo "OK"
