import {binanceLiquidationModel, coinGeckoModel, coinMarketCapMap, mergeLiquidationSources, strongestLiquidationLevels} from '../liquidation-provider-model.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {createLiquidationComparisonService, createProviderTotalsService, summarizeWhaleLiquidations} from '../liquidation-comparison-server.mjs';

const now = 1796100000000;
const base = {
  symbol: 'BTC', mark_price: 100, liq_price: 98, position_size: 20,
  position_value_usd: 2_000_000, update_time: now, user: 'not-returned',
};

test('combines USD by side around one mark and prevents overlapping Hyperliquid feeds', () => {
  const glass = summarizeWhaleLiquidations([
    base,
    {...base, liq_price: 102, position_size: -20, position_value_usd: 4_000_000},
    {...base, position_value_usd: 9_000_000, update_time: now - 11 * 60_000},
    {...base, liq_price: 0},
  ], now).get('BTC');
  assert.deepEqual(mergeLiquidationSources(null, null, glass).totals, {short: 4_000_000, long: 2_000_000});
  const gecko = {mark: 100, source: 'Gecko', updatedAt: now, levels: [
    {price: 98, usd: 20, side: 'long'}, {price: 103, usd: 500, side: 'short'},
  ]};
  const cmc = coinMarketCapMap({
    baseId: 1, coin: {symbol:'BTC'}, mark: 100, asOf: String(now),
    longBuckets: [], shortBuckets: [{price: 100, endPrice: 102, amount: 30}],
  }, 'BTC', 1, now);
  assert.deepEqual(mergeLiquidationSources(gecko, cmc, glass), {
    mark: 100, totals: {short: 30, long: 20},
    sources: [{source: 'Gecko', updatedAt: now}, {source: 'CoinMarketCap', updatedAt: now}],
  });
  assert.equal(mergeLiquidationSources(gecko, {...cmc, mark:105}, glass).sources.length, 1);
});

test('builds a USD estimate from open-interest changes and clears levels crossed by subsequent bars', () => {
  const times = Array.from({length: 12}, (_, index) => now - (11 - index) * 300_000);
  const fill = value => Array(12).fill(value);
  const data = {times, high: fill(100), low: fill(100), close: fill(100),
    oi_open: fill(1000), oi_close: fill(1000), data_to_ms: now};
  data.oi_close[10] += 100;
  data.low[11] = 99;
  const map = coinGeckoModel(data, now);
  const {totals} = mergeLiquidationSources(map, null, null);
  assert.ok(Math.abs(totals.long - 10_000 * 50 / 175) < 0.01);
  assert.ok(Math.abs(totals.short - 10_000 * 150 / 175) < 0.01);
  assert.equal(coinGeckoModel({...data, stale:true}, now), null);
});

test('missing API key makes no external calls', async () => {
  const load = createLiquidationComparisonService({fetcher: () => assert.fail('Unexpected request')});
  assert.deepEqual(await load(), {status: 'setup', rows: []});
});

test('fetches once per refresh across clients and handles provider access error', async () => {
  let timestamp = now;
  let requests = 0;
  const load = createLiquidationComparisonService({
    key: 'test-key', clock: () => timestamp,
    fetcher: async (url, options) => {
      requests++;
      assert.match(url, /\/hyperliquid\/whale-position$/);
      assert.equal(options.headers['CG-API-KEY'], 'test-key');
      return Response.json(timestamp === now ? {code: '0', data: [base]} : {code: '401'});
    },
  });
  const [first, second] = await Promise.all([load(), load()]);
  assert.equal(requests, 1);
  assert.equal(first.status, 'ready');
  assert.equal(first, second);
  assert.equal((await load()).rows.get('BTC').levels[0].usd, 2_000_000);
  assert.equal(requests, 1);
  timestamp += 60_001;
  assert.deepEqual(await load(), {status: 'access', rows: []});
  assert.equal(requests, 2);
});

test('reports the strongest in-range price and amount independently per side', () => {
  const levels = [
    {price: 97.9, usd: 500, side: 'long'},
    {price: 98, usd: 100, side: 'long'},
    {price: 99, usd: 60, side: 'long'},
    {price: 99, usd: 40, side: 'long'},
    {price: 101.5, usd: 200, side: 'short'},
    {price: 102, usd: 250, side: 'short'},
    {price: 102.1, usd: 900, side: 'short'},
  ];
  const result = strongestLiquidationLevels({mark: 100, updatedAt: now, levels});
  assert.deepEqual(result.levels, {
    short: {price: 102, usd: 250},
    long: {price: 99, usd: 100},
  });
  assert.equal(strongestLiquidationLevels({mark: 100, updatedAt: now, levels: []}).levels.short, null);
});

test('uses aligned Binance data after a CoinGecko 403 and identifies the fallback', async () => {
  const interval = 300_000;
  const markBars = Array.from({length: 13}, (_, index) => {
    const time = now - (12 - index) * interval;
    return [time, '100', '100', '100', '100', '0', time + interval - 1];
  });
  const interest = markBars.map(([timestamp], index) => ({
    symbol: 'BTCUSDT', timestamp, sumOpenInterest: index === 12 ? '1100' : '1000',
  }));
  assert.equal(binanceLiquidationModel(markBars, interest.slice(0, -1), 'BTCUSDT', now), null);

  const load = createProviderTotalsService({
    clock: () => now,
    fetcher: async url => {
      if (url.includes('coingecko.com')) return new Response(null, {status: 403});
      if (url.includes('markPriceKlines')) return Response.json(markBars);
      if (url.includes('openInterestHist')) return Response.json(interest);
      return new Response(null, {status: 404});
    },
  });
  const [row] = await load(['BTC']);
  assert.equal(row.providers.gecko.name, 'Binance model (fallback)');
  assert.ok(row.providers.gecko.levels.short.usd > 0);
  assert.ok(row.providers.gecko.levels.long.usd > 0);
  assert.deepEqual(row.sources.map(item => item.source), ['Binance model (fallback)']);
});

test('returns every tracked position for the selected coin without widening comparison totals', async () => {
  const load = createProviderTotalsService({
    key: 'test-key', clock: () => now,
    fetcher: async url => url.includes('coinglass.com') ? Response.json({code: '0', data: [
      base,
      {...base, liq_price: 105, position_size: -20, position_value_usd: 25},
      {...base, liq_price: 99, position_value_usd: 10},
      {...base, symbol: 'ETH'},
    ]}) : new Response(null, {status: 404}),
  });
  const [btc, eth] = await load(['BTC', 'ETH'], {includeWhaleRows: true});
  assert.deepEqual(btc.providers.glass.rows.map(({price}) => price), [99, 98, 105]);
  assert.equal(eth.providers.glass.rows.length, 1);
  assert.deepEqual(btc.totals, {long: 2_000_010, short: 0});
  assert.equal((await load(['BTC']))[0].providers.glass.rows, undefined);
});
