// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import type { Socket } from 'net';

/** A PRELOGIN answer is a few dozen bytes. */
const MAX_PRELOGIN_RESPONSE_BYTES = 4096;

/** Option token and values of MS-TDS 2.2.6.4. */
const ENCRYPTION = 0x01;
const ENCRYPT_ON = 0x01;
const ENCRYPT_REQ = 0x03;
const TERMINATOR = 0xff;

/** Whether the server agreed to encrypt; `undefined` while its first message is still arriving. */
function agreesToEncrypt(data: Buffer): boolean | undefined {
  const packets: Buffer[] = [];
  let offset = 0;
  let last = false;
  while (!last) {
    if (data.length < offset + 8) return undefined;
    const length = data.readUInt16BE(offset + 2);
    if (length < 8) return false;
    if (data.length < offset + length) return undefined;
    packets.push(data.subarray(offset + 8, offset + length));
    last = (data[offset + 1]! & 0x01) !== 0;
    offset += length;
  }
  const message = Buffer.concat(packets);
  let agreed = false;
  for (let option = 0; option + 5 <= message.length && message[option] !== TERMINATOR; option += 5) {
    if (message[option] !== ENCRYPTION) continue;
    const value = message[message.readUInt16BE(option + 1)];
    if (value !== ENCRYPT_ON && value !== ENCRYPT_REQ) return false;
    agreed = true;
  }
  return agreed;
}

/**
 * tedious 16 sends the login without TLS when the server's PRELOGIN answer declines encryption, even
 * with `encrypt: true`, so no certificate would be checked. Hang up on any answer but ON or REQ, before
 * the driver can reply to it.
 */
export function requireTdsEncryption(socket: Socket): Socket {
  let received = Buffer.alloc(0);
  const check = (chunk: Buffer): void => {
    received = Buffer.concat([received, chunk]);
    const agreed = received.length > MAX_PRELOGIN_RESPONSE_BYTES ? false : agreesToEncrypt(received);
    if (agreed === undefined) return;
    socket.removeListener('data', check);
    if (!agreed) socket.destroy(new Error('SCCM server did not agree to encrypt the connection'));
  };
  socket.on('data', check);
  return socket;
}
