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
  assert.throws(() => summarizeLiquidationMap('ETH', snapshot, now), /Invalid liquidation map/);
});

test('shared requests cache ready snapshots and keep failures distinct from unsupported markets', async () => {
  let calls = 0;
  const load = createLiquidationMapService({
    clock: () => now,
    fetcher: async url => {
      calls++;
      assert.equal(url.searchParams.get('range'), '1d');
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
  assert.deepEqual(await load('ETH'), {symbol: 'ETH', status: 'unavailable'});
});
