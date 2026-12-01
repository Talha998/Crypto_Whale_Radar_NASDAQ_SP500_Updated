import assert from 'node:assert/strict';
import test from 'node:test';
import {createLiquidationMapService, summarizeLiquidationMap} from '../liquidation-map-server.mjs';

const now = 1795258592158;
const snapshot = {
  symbol: 'BTC', currentPrice: 58_000, binWidth: 58, updatedAt: now,
  bins: [
    {price: 55_000, side: 'long', total: 90_000_000},
    {price: 57_500, side: 'long', total: 3_200_000},
    {price: 57_900, side: 'long', total: 1_000_000},
    {price: 58_100, side: 'long', total: 50_000_000},
    {price: 58_200, side: 'short', total: 2_000_000},
    {price: 58_350, side: 'short', total: 5_000_000},
    {price: 58_550, side: 'short', total: 5_000_000},
  ],
};

test('selects the strongest in-range estimated USD price bin on each side', () => {
  const result = summarizeLiquidationMap('BTC', snapshot, now);
  assert.deepEqual(result.levels, {
    long: {price: 57_500, usd: 3_200_000},
    short: {price: 58_350, usd: 5_000_000},
  });
});

test('empty, stale and invalid model data stay distinguishable', () => {
  assert.deepEqual(summarizeLiquidationMap('BTC', {...snapshot, bins: []}, now).levels, {long: null, short: null});
  assert.equal(summarizeLiquidationMap('BTC', snapshot, now + 31 * 60_000).status, 'stale');
  assert.throws(() => summarizeLiquidationMap('ETH', snapshot, now), /different symbol/);
});

test('shared requests cache ready snapshots and keep failures distinct from unsupported markets', async () => {
  let calls = 0;
  const load = createLiquidationMapService({
    clock: () => now,
    fetcher: async url => {
      calls++;
      assert.ok(['1d', '7d'].includes(url.searchParams.get('range')));
      const symbol = url.searchParams.get('symbol');
      if (symbol === 'BTC') return Response.json(snapshot);
      return new Response(null, {status: symbol === 'USDC' ? 404 : 503});
    },
  });
  const [first, second] = await Promise.all([load('BTC'), load('BTC')]);
  assert.equal(first.status, 'ready');
  assert.equal(first, second);
  assert.equal(calls, 1);
  assert.deepEqual(await load('USDC'), {symbol: 'USDC', status: 'unsupported'});
  assert.deepEqual(await load('ETH'), {
    symbol: 'ETH', status: 'unavailable', reason: 'CoinBoss returned HTTP 503.',
  });
});

test('uses a fresh 7-day map if the 1-day map fails and returns to the 1-day map after recovery', async () => {
  let time = now;
  const ranges = [];
  const load = createLiquidationMapService({
    clock: () => time,
    fetcher: async url => {
      const range = url.searchParams.get('range');
      ranges.push(range);
      return range === '1d' && time === now
        ? new Response(null, {status: 503})
        : Response.json({...snapshot, updatedAt: time});
    },
  });
  const fallback = await load('BTC');
  assert.equal(fallback.range, '7d');
  assert.equal(fallback.status, 'ready');
  assert.deepEqual(fallback.levels.short, {price: 58_350, usd: 5_000_000});
  assert.equal(await load('BTC'), fallback);
  time += 60_001;
  assert.equal((await load('BTC')).range, '1d');
  assert.deepEqual(ranges, ['1d', '7d', '1d']);
});

test('keeps the last real estimate during an outage and expires it after two hours', async () => {
  let time = now;
  const load = createLiquidationMapService({
    clock: () => time,
    fetcher: async () => {
      if (time === now) return Response.json(snapshot);
      throw new TypeError('fetch failed');
    },
  });
  const initial = await load('BTC');
  time += 61_000;
  const cached = await load('BTC');
  assert.equal(cached.status, 'stale');
  assert.equal(cached.updatedAt, now);
  assert.equal(cached.reason, 'Could not connect to CoinBoss.');
  assert.deepEqual(cached.levels, initial.levels);
  time = now + 2 * 60 * 60_000;
  assert.equal((await load('BTC')).status, 'unavailable');
});

test('rate limits are respected across symbols without masking a later recovery', async () => {
  let time = now;
  let calls = 0;
  const load = createLiquidationMapService({
    clock: () => time,
    fetcher: async () => {
      calls++;
      return time === now
        ? new Response(null, {status: 429, headers: {'Retry-After': '90'}})
        : Response.json(snapshot);
    },
  });
  assert.match((await load('BTC')).reason, /rate limit/);
  assert.match((await load('ETH')).reason, /rate limit/);
  assert.equal(calls, 1);
  time += 90_001;
  assert.equal((await load('BTC')).status, 'ready');
  assert.equal(calls, 2);
});

test('provider timestamps stay valid when the computer clock is behind or ahead', async () => {
  const headers = {Date: new Date(now + 5_000).toUTCString()};
  for (const offset of [-10 * 60_000, 45 * 60_000]) {
    const load = createLiquidationMapService({
      clock: () => now + offset,
      fetcher: async () => Response.json(snapshot, {headers}),
    });
    const row = await load('BTC');
    assert.equal(row.status, 'ready');
    assert.equal(row.updatedAt, now);
    assert.equal(row.levels.short.usd, 5_000_000);
  }
});

test('HTTP cache age counts toward staleness and retention despite clock skew', async () => {
  const load = createLiquidationMapService({
    clock: () => now - 10 * 60_000,
    fetcher: async () => Response.json(snapshot, {
      headers: {Date: new Date(now + 5_000).toUTCString(), Age: '2400'},
    }),
  });
  assert.equal((await load('BTC')).status, 'stale');
});

test('a timestamp ahead of the provider clock is rejected with a specific reason', async () => {
  const load = createLiquidationMapService({
    clock: () => now,
    fetcher: async () => Response.json({...snapshot, updatedAt: now + 10 * 60_000}, {
      headers: {Date: new Date(now).toUTCString()},
    }),
  });
  assert.deepEqual(await load('BTC'), {
    symbol: 'BTC', status: 'unavailable', reason: 'CoinBoss map timestamp is ahead of the response clock.',
  });
});
