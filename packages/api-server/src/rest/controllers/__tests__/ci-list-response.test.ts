// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import type { Response } from 'express';
import { mapInSlices, sendJsonSliced } from '../ci-list-response';

/** A clock that advances 1 ms per reading and a yield that records where it happened. */
function fixture() {
  let time = 0;
  const events: string[] = [];
  return {
    events,
    opts: {
      budgetMs: 2,
      now: () => time++,
      yieldTurn: async () => { events.push('yield'); },
    },
  };
}

/** The response surface sendJsonSliced touches; `send` receives the final string. */
function fakeRes() {
  const headers = new Map<string, string>();
  const sent: unknown[] = [];
  const res = {
    destroyed: false,
    get: (name: string) => headers.get(name.toLowerCase()),
    set: (name: string, value: string) => { headers.set(name.toLowerCase(), value); },
    send: (body: unknown) => { sent.push(body); },
  };
  return { res: res as unknown as Response, sent, headers, destroy: () => { res.destroyed = true; } };
}

describe('mapInSlices', () => {
  it('applies fn once per item in order and yields whenever the 2 ms budget has elapsed', async () => {
    const { events, opts } = fixture();
    const out = await mapInSlices([10, 20, 30, 40, 50], item => { events.push(`fn:${item}`); return item + 1; }, opts);
    expect(out).toEqual([11, 21, 31, 41, 51]);
    // Clock ticks once per reading: the slice budget is reached after every second item.
    expect(events).toEqual(['fn:10', 'fn:20', 'yield', 'fn:30', 'fn:40', 'yield', 'fn:50']);
  });

  it('never yields when the whole run fits one slice, and handles an empty list', async () => {
    const { events, opts } = fixture();
    expect(await mapInSlices([1], x => x * 2, { ...opts, budgetMs: 1000 })).toEqual([2]);
    expect(await mapInSlices([], x => x, opts)).toEqual([]);
    expect(events).toEqual([]);
  });

  it('yields to the real event loop by default so a timer can run mid-page', async () => {
    let timerFired = false;
    setTimeout(() => { timerFired = true; }, 0);
    let seenAtLastItem = false;
    const spin = (until: number) => { while (performance.now() < until); };
    await mapInSlices([1, 2, 3], item => {
      spin(performance.now() + 3);
      if (item === 3) seenAtLastItem = timerFired;
    });
    expect(seenAtLastItem).toBe(true);
  });
});

describe('sendJsonSliced', () => {
  const pagination = { total: 3, count: 3, offset: 0, limit: 100, page: 1, pageSize: 100, totalPages: 1 };
  const bodyFor = (rows: unknown[]) => JSON.stringify({ success: true, data: rows, pagination });

  it.each([
    ['nested objects', [{ id: 'a', nested: { list: [1, { deep: null }], flag: true }, n: 1.5 }, { id: 'b' }]],
    ['unicode incl. U+2028 and surrogate pairs', [{ name: 'line\u2028sep \u2029 \u00e9 \ud83d\ude00 "q" \\ \n' }]],
    ['undefined-valued keys', [{ id: 'a', gone: undefined, kept: null }]],
    ['undefined row (null in JSON)', [undefined, { id: 'a' }]],
    ['empty rows', []],
  ])('sends exactly the JSON.stringify output for %s', async (_name, rows) => {
    const { res, sent } = fakeRes();
    await sendJsonSliced(res, rows, pagination);
    expect(sent).toEqual([bodyFor(rows)]);
  });

  it('yields between row chunks and still sends the identical string', async () => {
    const { events, opts } = fixture();
    const rows = Array.from({ length: 5 }, (_, i) => ({ id: `ci-${i}` }));
    const { res, sent } = fakeRes();
    await sendJsonSliced(res, rows, pagination, opts);
    expect(events).toEqual(['yield', 'yield']);
    expect(sent).toEqual([bodyFor(rows)]);
  });

  it('sets Content-Type only when none is set', async () => {
    const plain = fakeRes();
    await sendJsonSliced(plain.res, [], pagination);
    expect(plain.headers.get('content-type')).toBe('application/json');
    const preset = fakeRes();
    preset.res.set('Content-Type', 'application/vnd.test+json');
    await sendJsonSliced(preset.res, [], pagination);
    expect(preset.headers.get('content-type')).toBe('application/vnd.test+json');
  });

  it('sends nothing when the response was destroyed while yielding', async () => {
    const { opts } = fixture();
    const { res, sent, destroy } = fakeRes();
    await sendJsonSliced(res, [{ id: 'a' }, { id: 'b' }, { id: 'c' }], pagination, {
      ...opts, yieldTurn: async () => { destroy(); },
    });
    expect(sent).toEqual([]);
  });
});
