// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-865: httpMetrics() on a bare express app. The registry is the real @cmdb/common one, in this module registry,
 * so the assertions read the samples a Prometheus scrape would see.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type ErrorRequestHandler } from 'express';
import request from 'supertest';
import { getMetricsRegistry } from '@cmdb/common';
import { httpMetrics } from '../http-metrics.middleware';

type Sample = { metricName?: string; labels: Record<string, string>; value: number };
const register = getMetricsRegistry().register;
const samples = async (metricName: string): Promise<Sample[]> =>
  (await register.getMetricsAsJSON()).flatMap(metric =>
    (metric.values as Sample[]).filter(sample => (sample.metricName ?? metric.name) === metricName));
const counts = async () => (await samples('cmdb_http_requests_total')).map(s => [s.labels, s.value]);
const durationObservations = async () =>
  (await samples('cmdb_http_request_duration_seconds_count')).map(s => [s.labels, s.value]);
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const errorHandler: ErrorRequestHandler = (_err, _req, res, _next) => { res.status(500).json({ error: 'boom' }); };

function buildApp() {
  const app = express();
  app.use(httpMetrics());
  app.get('/ok', (_req, res) => { res.json({ ok: true }); });
  app.get('/next-err', (_req, _res, next) => next(new Error('via next')));
  app.get('/throws', () => { throw new Error('thrown'); });
  const inner = express.Router();
  inner.get('/Items/:ItemId', (req, res) => { res.json({ id: req.params['ItemId'] }); });
  const outer = express.Router();
  outer.use('/Outer', inner);
  app.use('/Nest', outer);
  app.get(/^\/re\/(\d+)$/, (_req, res) => { res.json({}); });
  app.get(['/arr-a/:x', '/arr-b/:y'], (_req, res) => { res.json({}); });
  app.post('/echo', (req, res) => { res.send(req.body ?? 'x'); });
  app.get('/chunked', (_req, res) => { res.write('a'); res.end('b'); });
  app.use(errorHandler);
  return app;
}

beforeEach(() => { register.resetMetrics(); });

describe('httpMetrics', () => {
  const app = buildApp();

  it('records one count and one duration per request under the declared template, for success, next(err) and throw', async () => {
    await request(app).get('/ok').expect(200);
    await request(app).get('/next-err').expect(500);
    await request(app).get('/throws').expect(500);
    expect(await counts()).toEqual(expect.arrayContaining([
      [{ method: 'GET', route: '/ok', status_code: '200' }, 1],
      [{ method: 'GET', route: '/next-err', status_code: '500' }, 1],
      [{ method: 'GET', route: '/throws', status_code: '500' }, 1],
    ]));
    expect(await counts()).toHaveLength(3);
    expect(await durationObservations()).toHaveLength(3);
    expect((await durationObservations()).every(([, value]) => value === 1)).toBe(true);
  });

  it('labels a nested mount with the lowercased prefix and the declared template, never the raw id', async () => {
    await request(app).get('/Nest/Outer/Items/abc123').expect(200);
    expect(await counts()).toEqual([[{ method: 'GET', route: '/nest/outer/Items/:ItemId', status_code: '200' }, 1]]);
    expect(await register.metrics()).not.toContain('abc123');
  });

  it('labels a request no route matched as unmatched, without the URL', async () => {
    await request(app).get('/no/such/path-secret77').expect(404);
    expect(await counts()).toEqual([[{ method: 'GET', route: 'unmatched', status_code: '404' }, 1]]);
    expect(await register.metrics()).not.toContain('secret77');
  });

  it('labels RegExp and array routes as <pattern>', async () => {
    await request(app).get('/re/12345').expect(200);
    await request(app).get('/arr-b/val99').expect(200);
    expect(await counts()).toEqual([[{ method: 'GET', route: '<pattern>', status_code: '200' }, 2]]);
    expect(await register.metrics()).not.toMatch(/12345|val99/);
  });

  it('records request and response sizes from Content-Length, and nothing when the size is unknown', async () => {
    const body = JSON.stringify({ hello: 'world' });
    await request(app).post('/echo').set('Content-Type', 'application/json').send(body).expect(200);
    const requestSizes = await samples('cmdb_http_request_size_bytes_sum');
    const responseSizes = await samples('cmdb_http_response_size_bytes_sum');
    expect(requestSizes.map(s => [s.labels, s.value])).toEqual([[{ method: 'POST', route: '/echo' }, body.length]]);
    expect(responseSizes).toHaveLength(1);
    expect(responseSizes[0]!.value).toBeGreaterThan(0);

    register.resetMetrics();
    await request(app).get('/chunked').expect(200);
    expect(await samples('cmdb_http_request_size_bytes_count')).toEqual([]);
    expect(await samples('cmdb_http_response_size_bytes_count')).toEqual([]);
    expect(await counts()).toEqual([[{ method: 'GET', route: '/chunked', status_code: '200' }, 1]]);
  });

  it('records nothing, and throws nothing, for a request the client aborts before the handler answers', async () => {
    const aborted = express();
    aborted.use(httpMetrics());
    let release: () => void = () => {};
    let entered: () => void = () => {};
    const handlerEntered = new Promise<void>(resolve => { entered = resolve; });
    aborted.get('/slow', (_req, res) => { entered(); release = () => res.end(); });
    const server = aborted.listen(0);
    const uncaught = jest.fn();
    process.once('uncaughtException', uncaught);
    try {
      const { port } = server.address() as AddressInfo;
      const clientRequest = http.get({ port, path: '/slow' });
      clientRequest.on('error', () => {});
      await handlerEntered;
      clientRequest.destroy();
      await wait(100);
      expect(await counts()).toEqual([]);
      expect(await durationObservations()).toEqual([]);
      release();
      await wait(50);
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      process.removeListener('uncaughtException', uncaught);
      await new Promise(resolve => server.close(resolve));
    }
  });
});
