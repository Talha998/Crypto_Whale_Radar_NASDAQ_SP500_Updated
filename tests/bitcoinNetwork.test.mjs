import assert from 'node:assert/strict';
import test from 'node:test';
import { createBitcoinNetworkService } from '../bitcoin-network-server.mjs';
import { LiveMinuteFlow } from '../src/netflow/liveMinuteFlow.js';
import { createLiveRestService } from '../spot-live-rest-server.mjs';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 2, 11, 13);
const point = (time, total_nodes) => ({ timestamp: time / 1000, total_nodes });
const response = results => ({ ok: true, json: async () => ({ results }) });

const nodeResponse = (time, addresses, count = addresses.length) => ({
  ok: true,
  json: async () => ({
    ...point(time, count),
    nodes: Object.fromEntries(addresses.map(address => [address, []])),
  }),
});

test('counts separately which addresses appeared and disappeared against the closest 24h snapshot', async () => {
  const current = NOW - HOUR;
  const previous = NOW - 25 * HOUR;
  let calls = 0;
  const service = createBitcoinNetworkService({
    clock: () => NOW,
    fetcher: async url => {
      calls++;
      if (url.includes('?limit=')) {
        return response([point(current, 3), point(previous - HOUR, 4), point(previous, 2),
          point(NOW + HOUR, 100), point(NOW, null)]);
      }
      if (url.endsWith(`/${current / 1000}/`)) return nodeResponse(current, ['a', 'b', 'c']);
      assert.ok(url.endsWith(`/${previous / 1000}/`));
      return nodeResponse(previous, ['a', 'd']);
    },
  });

  const expected = { status: 'ready', snapshot: {
    count: 3, snapshotAt: current,
    comparison: { count: 2, snapshotAt: previous },
    nodeTotals: { appeared: 2, disappeared: 1 },
  } };
  assert.deepEqual(await Promise.all([service(), service()]), [expected, expected]);
  assert.deepEqual(await service(), expected);
  assert.equal(calls, 3);
});

test('keeps net count available if the address comparison is incomplete', async () => {
  const previous = NOW - 24 * HOUR;
  const service = createBitcoinNetworkService({
    clock: () => NOW,
    fetcher: async url => {
      if (url.includes('?limit=')) return response([point(NOW, 3), point(previous, 2)]);
      return url.endsWith(`/${NOW / 1000}/`)
        ? nodeResponse(NOW, ['a', 'b'], 3) : nodeResponse(previous, ['a', 'd']);
    },
  });

  assert.deepEqual(await service(), { status: 'ready', snapshot: {
    count: 3, snapshotAt: NOW,
    comparison: { count: 2, snapshotAt: previous },
    nodeTotals: null,
  } });
});

test('keeps a dated last-known count when a refresh fails', async () => {
  let now = NOW;
  let fail = true;
  const service = createBitcoinNetworkService({
    clock: () => now,
    fetcher: async () => fail ? { ok: false } : response([point(NOW, 21_480)]),
  });

  assert.deepEqual(await service(), { status: 'unavailable', snapshot: null });
  fail = false;
  now += 60_000;
  const result = await service();
  assert.equal(result.status, 'ready');
  assert.equal(result.snapshot.comparison, null);
  fail = true;
  now += 5 * 60_000;
  assert.deepEqual(await service(), { status: 'stale', snapshot: result.snapshot });
});

test('WebSocket reports observed price move only on a complete rolling window', () => {
  const flow = new LiveMinuteFlow(NOW, ['BTC']);
  const trade = (a, T, p, m) => ({ e: 'aggTrade', s: 'BTCUSDT', a, T, p, q: '1', m });
  assert.equal(flow.ingest(trade(1, NOW + 1000, '100', false), NOW + 1000).priceChangePct, null);
  const latest = flow.ingest(trade(2, NOW + 60_000, '99', true), NOW + 60_000);
  assert.equal(latest.priceChangePct, -1);
  assert.equal(latest.windowEnd, NOW + 60_000);
  assert.equal(latest.net, 1);
  assert.equal(flow.snapshot(NOW + 61_000)[0].priceChangePct, null);
});

test('REST computes observed price change from the same trades as net pressure', async () => {
  const service = createLiveRestService({
    clock: () => NOW,
    fetcher: async url => ({
      ok: true, json: async () => url.endsWith('/time') ? { serverTime: NOW } : [
        { a: 1, T: NOW - 59_000, p: '100', q: '1', m: false },
        { a: 2, T: NOW - 1000, p: '101', q: '1', m: true },
      ],
    }),
  });

  const { rows: [btc] } = await service(['BTC']);
  assert.equal(btc.priceChangePct, 1);
  assert.equal(btc.net, -1);
  assert.equal(btc.asOf, NOW);
});
