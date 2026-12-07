// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-865: gate decisions that never reach the routes through a client that is gone: a destroyed socket on arrival and
 * a response that closes while queued. Each counts `client_left` exactly once, sends nothing, never runs `work` and
 * never touches the wait histogram. Real @cmdb/common metrics; the gate is driven directly.
 */
import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { orgReadGateTotal, orgReadGateWait } from '@cmdb/common';
import { orgReadGate } from '../org-read-gate';

const decisions = async () => Object.fromEntries(
  (await orgReadGateTotal.get()).values.map(sample => [sample.labels['outcome'], sample.value]));
const waitObservations = async () => (await orgReadGateWait.get()).values
  .filter(sample => sample.metricName === 'cmdb_org_read_gate_wait_seconds_count' && sample.value > 0);

const sent: unknown[] = [];
const released: Array<() => void> = [];
let works = 0;
const gate = orgReadGate(503, { busy: true }, () => {
  works++;
  return new Promise<void>(resolve => { released.push(resolve); });
});

function call(org: string, socketDestroyed = false) {
  const res = Object.assign(new EventEmitter(), {
    status: () => res,
    json: (body: unknown) => { sent.push(body); return res; },
  });
  const req = { user: { _organizationId: org }, socket: { destroyed: socketDestroyed } };
  const next = jest.fn();
  gate(req as unknown as Request, res as unknown as Response, next);
  return { res, next };
}
const ORG = '44444444-4444-4444-8444-444444444444';
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

beforeEach(() => {
  orgReadGateTotal.reset();
  orgReadGateWait.reset();
  sent.length = 0;
  works = 0;
});
afterEach(async () => {
  while (released.length > 0) { released.shift()!(); await settle(); }
});

it('counts a destroyed socket on arrival as client_left once, with no observation, no response and no work', async () => {
  call(ORG);
  call(ORG);
  expect(works).toBe(2);
  const gone = call(ORG, true);
  await settle();
  expect(works).toBe(2);
  expect(sent).toEqual([]);
  expect(gone.next).not.toHaveBeenCalled();
  expect(await decisions()).toEqual({ immediate: 2, client_left: 1 });
  expect(await waitObservations()).toEqual([]);
});

it('removes a waiter whose response closes while queued: client_left once, no observation, never runs', async () => {
  call(ORG);
  call(ORG);
  const waiter = call(ORG);
  expect(works).toBe(2);
  waiter.res.emit('close');
  expect(await decisions()).toEqual({ immediate: 2, client_left: 1 });
  released.splice(0).forEach(release => release());
  await settle();
  expect(works).toBe(2);
  expect(sent).toEqual([]);
  expect(await decisions()).toEqual({ immediate: 2, client_left: 1 });
  expect(await waitObservations()).toEqual([]);
});
