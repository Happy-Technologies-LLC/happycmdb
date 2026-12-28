// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * The only outbound clients connectors use (HAP-4189). Every socket goes to an address that passed
 * the connector egress rule at the moment of connecting, so a name that was allowed when the
 * configuration was saved cannot later be pointed at an address that is not.
 */

import { AsyncLocalStorage } from 'async_hooks';
import http from 'http';
import https from 'https';
import net from 'net';
import type { Duplex } from 'stream';

import { connectConnectorHost, resolveConnectorHost } from '@cmdb/common';
import axios, { type AxiosInstance, type CreateAxiosDefaults } from 'axios';

/** Connector API pages are far larger than discovery's 1 MiB. A code constant, never configuration. */
const MAX_CONNECTOR_RESPONSE_BYTES = 32 * 1024 * 1024;

/** tedious's default connect timeout. */
const CONNECT_TIMEOUT_MS = 15000;

/**
 * Set for the duration of a connector run. A policy refusal is recorded here, at the socket boundary,
 * because connectors replace the errors they catch and the run must still be recorded as failed.
 */
export const targetRefusals = new AsyncLocalStorage<{ refused: boolean }>();

/** A lookup that itself failed (`cause`) opens no connection either, but is an ordinary error. */
function noteRefusal(error: Error): never {
  const run = targetRefusals.getStore();
  if (run !== undefined && error.cause === undefined) {
    run.refused = true;
  }
  throw error;
}

/**
 * The address a connection to `host` may use. `connectConnectorHost` gets the address twice on
 * purpose: given the name, it would require a second DNS answer to match the first, which rotating
 * SaaS DNS fails.
 */
async function checkedAddress(host: string): Promise<string> {
  try {
    const address = await resolveConnectorHost(host);
    return await connectConnectorHost(address, address);
  } catch (error) {
    return noteRefusal(error as Error);
  }
}

/** `net.connect` resolves through this, so the address it dials is the address that was checked. */
const checkedLookup: net.LookupFunction = (hostname, options, callback) => {
  checkedAddress(hostname).then(
    address => {
      const family = net.isIP(address);
      if (options.all === true) {
        callback(null, [{ address, family }]);
      } else {
        callback(null, address, family);
      }
    },
    (error: Error) => callback(error, '', 0)
  );
};

type CreateConnection = (
  options: http.ClientRequestArgs,
  callback?: (error: Error | null, socket?: Duplex) => void
) => Duplex | undefined;

/** Node skips `lookup` for a literal address, so that one is checked before the socket is made. */
function checkLiteralHosts<T extends http.Agent>(agent: T): T {
  const target = agent as unknown as { createConnection: CreateConnection };
  const connect = target.createConnection.bind(agent);
  target.createConnection = (options, callback) => {
    const host = options.host;
    if (host === undefined || host === null || net.isIP(host) === 0) {
      return connect(options);
    }
    connectConnectorHost(host, host).catch(noteRefusal).then(
      () => callback?.(null, connect(options)),
      (error: Error) => callback?.(error)
    );
    return undefined;
  };
  return agent;
}

/**
 * An axios client for connector traffic. Environment proxies are ignored, redirects are not
 * followed and responses are capped; the caller's config cannot change that or where sockets go.
 */
export function createConnectorHttpClient(
  axiosConfig: CreateAxiosDefaults,
  tlsOptions?: Pick<https.AgentOptions, 'ca' | 'rejectUnauthorized'>
): AxiosInstance {
  return axios.create({
    ...axiosConfig,
    httpAgent: checkLiteralHosts(new http.Agent({ lookup: checkedLookup })),
    httpsAgent: checkLiteralHosts(new https.Agent({
      lookup: checkedLookup,
      ...(tlsOptions?.ca !== undefined ? { ca: tlsOptions.ca } : {}),
      rejectUnauthorized: tlsOptions?.rejectUnauthorized ?? true,
    })),
    proxy: false,
    maxRedirects: 0,
    maxContentLength: MAX_CONNECTOR_RESPONSE_BYTES,
    // Each of these would replace the agents above as the way a request leaves the process.
    adapter: 'http',
    socketPath: null,
    transport: undefined,
    httpVersion: 1,
  });
}

/**
 * A socket factory for a non-HTTP client (mssql/tedious): `connect` takes no target and dials only
 * the address checked here, including after a server-side routing redirect.
 */
export async function createCheckedSocketConnector(
  host: string,
  port: number
): Promise<{ address: string; connect: () => Promise<net.Socket> }> {
  const address = await checkedAddress(host);
  const connect = (): Promise<net.Socket> => new Promise((resolve, reject) => {
    const socket = net.connect({ host: address, port });
    const fail = (error: Error): void => {
      socket.destroy();
      reject(error);
    };
    const timedOut = (): void => fail(new Error('Connection timed out'));
    socket.setTimeout(CONNECT_TIMEOUT_MS, timedOut);
    socket.once('error', fail);
    socket.once('connect', () => {
      socket.setTimeout(0);
      socket.removeListener('timeout', timedOut);
      socket.removeListener('error', fail);
      resolve(socket);
    });
  });
  return { address, connect };
}
