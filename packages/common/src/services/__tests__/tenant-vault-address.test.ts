// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

// HAP-3609: the address a tenant may store in its own Vault binding.
import { tenantVaultAddressUrl, vaultAddressUrl } from '../secret-ref';

describe('tenantVaultAddressUrl', () => {
  it.each([
    // not https, or not an address vaultAddressUrl accepts at all
    'http://vault.example.test',
    'http://127.0.0.1:8200',
    'https://user@vault.example.test',
    'https://vault.example.test?x=1',
    'ftp://vault.example.test',
    'vault.example.test',
    // names of this host and of the metadata services, in any case and with trailing dots
    'https://localhost:8200',
    'https://LOCALHOST.',
    'https://localhost..',
    'https://vault.localhost',
    'https://a.b.LocalHost.',
    'https://metadata',
    'https://Metadata.',
    'https://metadata.google.internal',
    'https://metadata.google.internal./v1',
    // 0.0.0.0/8, 127.0.0.0/8 and the other spellings the URL parser normalizes to them
    'https://0.0.0.0',
    'https://0.255.255.255',
    'https://127.0.0.1',
    'https://127.255.255.254:8200',
    'https://127.0.0.1.',
    'https://127.0.0.1..',
    'https://127.1',
    'https://2130706433',
    'https://0x7f.1',
    'https://0177.0.0.1',
    'https://%31%32%37.0.0.1',
    'https://%6cocalhost',
    // link-local and the cloud metadata literals
    'https://169.254.0.1',
    'https://169.254.169.254',
    'https://169.254.170.2',
    'https://168.63.129.16',
    'https://100.100.100.200',
    'https://192.0.0.192',
    // IPv6 ::/96, fe80::/10 and the two metadata addresses
    'https://[::]',
    'https://[::1]',
    'https://[0:0:0:0:0:0:0:1]:8200',
    'https://[::127.0.0.1]',
    'https://[::10.1.2.3]',
    'https://[fe80::1]',
    'https://[febf:ffff::1]',
    'https://[fd00:ec2::254]',
    'https://[FD00:EC2:0::254]',
    'https://[fd20:ce::254]',
    // the refused IPv4 ranges as IPv4-mapped and NAT64 addresses
    'https://[::ffff:127.0.0.1]',
    'https://[::ffff:169.254.169.254]',
    'https://[::ffff:0.0.0.1]',
    'https://[::ffff:168.63.129.16]',
    'https://[::ffff:100.100.100.200]',
    'https://[::ffff:192.0.0.192]',
    'https://[64:ff9b::0.0.0.1]',
    'https://[64:ff9b::127.0.0.1]',
    'https://[64:ff9b::169.254.169.254]',
    'https://[64:ff9b::168.63.129.16]',
    'https://[64:ff9b::100.100.100.200]',
    'https://[64:ff9b::192.0.0.192]',
  ])('refuses %s', address => {
    expect(tenantVaultAddressUrl(address)).toBeNull();
  });

  it.each([
    'https://vault.example.test',
    'https://vault.example.test:8200/v1-proxy',
    'https://10.1.2.3:8200',
    'https://172.16.0.1',
    'https://172.31.255.255',
    'https://192.168.1.5',
    'https://100.64.0.1',
    'https://[fd12::1]',
    'https://[fc00::1]',
    'https://[::ffff:10.1.2.3]',
    'https://[64:ff9b::10.1.2.3]',
    // neighbours of the refused literals and names
    'https://1.0.0.1',
    'https://126.255.255.255',
    'https://128.0.0.1',
    'https://169.253.255.255',
    'https://169.255.0.1',
    'https://168.63.129.17',
    'https://100.100.100.201',
    'https://192.0.0.193',
    'https://[fec0::1]',
    'https://[fd00:ec2::253]',
    'https://[fd20:ce::255]',
    'https://[::1:0:0]',
    'https://localhost.example.test',
    'https://notlocalhost',
    'https://metadata.example.test',
  ])('accepts %s', address => {
    expect(tenantVaultAddressUrl(address)).toBeInstanceOf(URL);
  });

  it('refuses a non-string and leaves vaultAddressUrl as it was: loopback http stays valid there', () => {
    expect(tenantVaultAddressUrl(undefined)).toBeNull();
    expect(tenantVaultAddressUrl(['https://vault.example.test'])).toBeNull();
    expect(vaultAddressUrl('http://127.0.0.1:8200')).toBeInstanceOf(URL);
    expect(vaultAddressUrl('https://169.254.169.254')).toBeInstanceOf(URL);
  });
});
