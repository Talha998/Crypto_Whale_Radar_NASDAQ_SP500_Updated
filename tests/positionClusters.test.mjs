import assert from 'node:assert/strict';
import test from 'node:test';
import {activeUsdtPerpetualCoins, createBinanceNearbyService, nearestBinanceLevels, summarizeNearbyLevels} from '../position-clusters-server.mjs';

test('includes estimates beyond 2% and drops crossed thresholds', () => {
  const map = {
    updatedAt: 20,
    levels: [
      {side: 'long', price: 98, entry: 103, usd: 20_000},
      {side: 'short', price: 101, entry: 99, usd: 40_000},
      {side: 'short', price: 101, entry: 99, usd: 10_000},
      {side: 'short', price: 100.2, entry: 98, usd: 10_000},
      {side: 'long', price: 97.99, entry: 103, usd: 20_000},
      {side: 'short', price: 99, entry: 95, usd: 20_000},
    ],
  };
  const candles = [[0, '100', '130', '80'], [20, '100', '100.5', '99.9']];
  const rows = nearestBinanceLevels(map, 100, candles);
  assert.deepEqual(rows.map(({side, price, entry, distancePct, usd}) => [side, price, entry, distancePct, usd]), [
    ['short', 101, 99, 1, 50_000],
    ['long', 98, 103, 2, 20_000],
    ['long', 97.99, 103, Math.abs(97.99 - 100), 20_000],
  ]);
  assert.ok(rows.every(row => !('wallets' in row)));
});

const perpetual = symbol => ({symbol, status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT'});

test('discovers only active USDT perpetuals and keeps non-ASCII contract symbols', () => {
  assert.deepEqual(new Set(activeUsdtPerpetualCoins({symbols: [
    perpetual('BTCUSDT'), perpetual('SOLUSDT'), perpetual('币安人生USDT'),
    {...perpetual('OLDUSDT'), status: 'CLOSE'},
    {...perpetual('BTCUSDC'), quoteAsset: 'USDC'},
    {...perpetual('BTCUSDT'), contractType: 'CURRENT_QUARTER'},
  ]})), new Set(['BTC', 'SOL', '币安人生']));
});

test('loads BTC by default and caches eligible contracts independently', async () => {
  const bar = 300_000;
  const now = 1_800_000_000_000;
  let time = now;
  const start = now - 15 * bar;
  const candles = Array.from({length: 15}, (_, i) =>
    [start + i * bar, '100', '100.1', '99.9', '100', '0', start + (i + 1) * bar - 1]);
  const calls = [];
  const {load, catalog} = createBinanceNearbyService({
    clock: () => time,
    fetcher: async input => {
      const url = new URL(input);
      calls.push(url);
      const symbol = url.searchParams.get('symbol');
      if (url.pathname.endsWith('exchangeInfo')) {
        return Response.json({symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'].map(perpetual)});
      }
      if (url.pathname.endsWith('premiumIndex')) {
        return Response.json({symbol, markPrice: '100', time: symbol === 'ETHUSDT' ? time - 600_000 : time});
      }
      if (url.pathname.endsWith('markPriceKlines')) return Response.json(candles);
      return Response.json(Array.from({length: 16}, (_, i) => ({
        symbol, timestamp: start + i * bar, sumOpenInterest: String(1000 + i + (i === 15 ? 4000 : 0)),
      })));
    },
  });
  const first = await load();
  assert.deepEqual(first.coins.map(coin => coin.coin), ['BTC']);
  assert.deepEqual(await catalog(), {coins: ['BTC', 'ETH', 'SOL'], status: 'ready'});
  assert.equal(calls.length, 4);

  const [snapshot, concurrent] = await Promise.all([load(['SOL', 'ETH', 'USDC']), load(['SOL'])]);
  const [sol, eth, unsupported] = snapshot.coins;
  assert.equal(concurrent.coins[0], sol);
  assert.equal(sol.status, 'ready');
  assert.equal(sol.mark, 100);
  assert.ok(sol.rows.length > 0);
  assert.ok(sol.rows.every(row => row.entry === 100));
  assert.ok(sol.rows.some(row => row.distancePct > 2));
  const nearby = await load(['SOL'], {nearbyOnly: true});
  assert.equal(snapshot.bandPct, null);
  assert.equal(nearby.bandPct, 2);
  assert.ok(nearby.coins[0].rows.every(row => row.distancePct <= 2));
  assert.ok(sol.rows.find(row => row.id === nearby.coins[0].rows[0].id).usd > nearby.coins[0].rows[0].usd);
  assert.equal(eth.status, 'markUnavailable');
  assert.equal(unsupported.status, 'unsupported');
  assert.equal(calls.length, 10);
  assert.ok(calls.every(url => url.hostname === 'fapi.binance.com'));
  assert.ok(calls.every(url => url.searchParams.get('symbol') !== 'USDCUSDT'));

  time += 30_000;
  const refreshed = await load(['SOL']);
  assert.equal(refreshed.coins[0].markTime, time);
  assert.equal(calls.length, 11);
  assert.match(calls.at(-1).pathname, /premiumIndex$/);
});

test('list-only bias uses the biggest single level and reports a nearer opposite level independently', () => {
  const nearest = {side: 'long', price: 49_129.66, usd: 1_690_000, distancePct: 0.19};
  const largerLong = {side: 'long', price: 49_052.24, usd: 1_710_000, distancePct: 0.35};
  const largestShort = {side: 'short', price: 49_624.64, usd: 5_980_000, distancePct: 0.81};
  const rows = [nearest, largerLong, largestShort];
  assert.deepEqual(summarizeNearbyLevels(rows), {
    largest: {long: largerLong, short: largestShort}, nearest, bias: 'up',
    totals: {long: {count: 2, usd: 3_400_000}, short: {count: 1, usd: 5_980_000}},
  });
  assert.equal(summarizeNearbyLevels(rows.slice(0, 2)).bias, 'down');
  assert.equal(summarizeNearbyLevels([nearest, {...largestShort, usd: nearest.usd}]).bias, 'balanced');
  assert.deepEqual(summarizeNearbyLevels([]).totals, {
    long: {count: 0, usd: 0}, short: {count: 0, usd: 0},
  });
  assert.equal(summarizeNearbyLevels([]).bias, null);
});
