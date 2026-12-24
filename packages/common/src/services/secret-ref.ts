// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3525: shape rules for a `secret_ref` discovery credential. The record stores where a secret lives (provider, path,
 * field) and the non-secret SSH identity (username, port); the value itself is fetched per use and never stored.
 */

import { BlockList, isIPv4, isIPv6 } from 'net';

import { CredentialProtocolAdapter } from './credential-protocol-adapter';

/** Fixed, value-free message for every malformed reference (no client value is ever echoed). */
export const INVALID_SECRET_REF = 'Invalid secret reference';
/** Only the SSH discovery protocols can hold a reference in this slice. */
export const SECRET_REF_PROTOCOLS = ['ssh_password', 'ssh_key'] as const;
export type SecretRefProtocol = (typeof SECRET_REF_PROTOCOLS)[number];
export type SecretRef = { provider: 'vault'; path: string; field: string };

export type SecretRefParse =
  | { ok: true; username: string; port?: number; ref: SecretRef }
  | { ok: false };

const NO_CONTROL = /^[\u0020-\u007e\u0080-\uffff]*$/;
const SEGMENT = /^[A-Za-z0-9_.-]+$/;
const FIELD = /^[A-Za-z0-9_.-]{1,128}$/;
const MOUNT = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/;
const ADDRESS = /^https?:\/\/[^/?#@]+(\/[^?#@]*)?$/;
const MAX_PATH = 512;
const MAX_USERNAME = 256;
const ALLOWED_KEYS: ReadonlySet<string> = new Set(['username', 'port', 'secret_ref']);
const REF_KEYS = ['field', 'path', 'provider'];

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** True when the credentials object has an own key `secret_ref`, whatever it holds. */
export function isSecretRefCredentials(credentials: unknown): boolean {
  return (
    isPlainObject(credentials) && Object.prototype.hasOwnProperty.call(credentials, 'secret_ref')
  );
}

/** A `/`-separated Vault path: 1-512 characters, safe segments only, no `.`/`..`, no empty segment, no edge slash. */
export function isSecretPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length < 1 || path.length > MAX_PATH) {
    return false;
  }
  return path
    .split('/')
    .every((segment) => SEGMENT.test(segment) && segment !== '.' && segment !== '..');
}

export function isSecretField(field: unknown): field is string {
  return typeof field === 'string' && FIELD.test(field);
}

/** A KV or auth mount: safe segments separated by single slashes. */
export function isVaultMount(mount: unknown): mount is string {
  return typeof mount === 'string' && mount.length <= 128 && MOUNT.test(mount);
}

/** A tenant path prefix has the shape of a path. */
export const isPathPrefix = isSecretPath;

/** The structural address rule shared with the bindings CHECK; transport policy (https, loopback) is in `vaultAddressUrl`. */
export function isVaultAddressShape(address: unknown): address is string {
  return (
    typeof address === 'string' &&
    address.length <= 2048 &&
    ADDRESS.test(address) &&
    NO_CONTROL.test(address)
  );
}

/**
 * The parsed Vault address when it is acceptable: https, or http to a literal loopback host (127.0.0.0/8, [::1]) for
 * tests; no userinfo, query or fragment. Anything else is null and no request may be made.
 */
export function vaultAddressUrl(address: unknown): URL | null {
  if (!isVaultAddressShape(address)) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return null;
  }
  if (url.protocol === 'https:') {
    return url;
  }
  const loopback = url.hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(url.hostname);
  return url.protocol === 'http:' && loopback ? url : null;
}

// HAP-3609: what a tenant may not name as its own Vault: this host, link-local, unspecified and the cloud metadata
// services. Private ranges stay allowed (a customer's Vault is normally on one). BlockList applies the IPv4 rows to
// IPv4-mapped IPv6 itself; NAT64 (64:ff9b::/96) needs rows of its own.
const REFUSED_IPV4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['168.63.129.16', 32],
  ['100.100.100.200', 32],
  ['192.0.0.192', 32],
];
const REFUSED_IPV6: ReadonlyArray<readonly [string, number]> = [
  ['::', 96], // unspecified, loopback, IPv4-compatible
  ['fe80::', 10],
  ['fd00:ec2::254', 128],
  ['fd20:ce::254', 128],
];
const REFUSED_ADDRESSES = new BlockList();
for (const [address, prefix] of REFUSED_IPV4) {
  REFUSED_ADDRESSES.addSubnet(address, prefix, 'ipv4');
  REFUSED_ADDRESSES.addSubnet(`64:ff9b::${address}`, 96 + prefix, 'ipv6');
}
for (const [address, prefix] of REFUSED_IPV6) {
  REFUSED_ADDRESSES.addSubnet(address, prefix, 'ipv6');
}
const REFUSED_HOSTNAME = /^(?:(?:.*\.)?localhost|metadata|metadata\.google\.internal)$/;

/**
 * `vaultAddressUrl` narrowed to what a tenant may store: https only, and a host that is not a refused name or literal
 * address. Only the literal is judged (the URL parser has already lowercased the host and normalized decimal, hex, octal
 * and short IPv4 forms): a hostname can resolve to a refused address, so whoever connects must check the resolved IP.
 */
export function tenantVaultAddressUrl(address: unknown): URL | null {
  const url = vaultAddressUrl(address);
  if (url === null || url.protocol !== 'https:') {
    return null;
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (isIPv4(host)) {
    return REFUSED_ADDRESSES.check(host, 'ipv4') ? null : url;
  }
  if (isIPv6(host)) {
    return REFUSED_ADDRESSES.check(host, 'ipv6') ? null : url;
  }
  return REFUSED_HOSTNAME.test(host) ? null : url;
}

/**
 * Parses a `secret_ref` credentials object for an SSH protocol. Only `username`, `port` and `secret_ref` may be present:
 * a stored password, private key or passphrase beside a reference is malformed (a passphrase for a Vault-held key is not
 * supported in this slice).
 */
export function parseSecretRefCredentials(protocol: unknown, credentials: unknown): SecretRefParse {
  if (!(SECRET_REF_PROTOCOLS as readonly unknown[]).includes(protocol)) {
    return { ok: false };
  }
  if (!isPlainObject(credentials) || !isSecretRefCredentials(credentials)) {
    return { ok: false };
  }
  const keys = Object.keys(credentials);
  if (!keys.every((key) => ALLOWED_KEYS.has(key)) || !keys.includes('username')) {
    return { ok: false };
  }
  const { username, port, secret_ref: ref } = credentials;
  if (
    typeof username !== 'string' ||
    username.length < 1 ||
    username.length > MAX_USERNAME ||
    !NO_CONTROL.test(username)
  ) {
    return { ok: false };
  }
  if (port !== undefined && !CredentialProtocolAdapter.isSshPort(port)) {
    return { ok: false };
  }
  if (!isPlainObject(ref) || Object.keys(ref).sort().join(',') !== REF_KEYS.join(',')) {
    return { ok: false };
  }
  if (ref['provider'] !== 'vault' || !isSecretPath(ref['path']) || !isSecretField(ref['field'])) {
    return { ok: false };
  }
  return {
    ok: true,
    username,
    ...(port === undefined ? {} : { port }),
    ref: { provider: 'vault', path: ref['path'], field: ref['field'] },
  };
}

/** True only when `path` is the prefix itself or lies below it on a segment boundary. */
export function pathWithinPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}
