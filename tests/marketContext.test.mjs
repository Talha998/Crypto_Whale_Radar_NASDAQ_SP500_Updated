import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {accountRatioContext, breadthUniverse, candleContext, countBreadth, createLiquidationSamples,
  createMarketContextService, createTradeWindows, interestContext, marketContextPlugin, reportedLiquidation} from '../market-context-server.mjs';
import {describeMarket} from '../src/netflow/marketContext.js';

const now = Date.parse('2026-12-24T10:00:00Z');
const minute = 60_000;
const candle = time => [time, '100', 0, 0, '101', 0, 0, '1000', 0, 0, '600'];
const candles = Array.from({length: 61}, (_, index) => candle(now - (60 - index) * minute));
const interest = [
  {symbol: 'BTCUSDT', timestamp: now - 15 * minute, sumOpenInterest: '100', sumOpenInterestValue: '10000'},
  {symbol: 'BTCUSDT', timestamp: now, sumOpenInterest: '95', sumOpenInterestValue: '15000'},
];

test('uses completed candle windows and rejects missing minutes for taker flow', () => {
  const data = candleContext(candles, now + 20_000);
  assert.equal(data.asOf, now);
  assert.deepEqual(Object.values(data.windows).map(window => window.net), [200, 1000, 3000, 12000]);
  assert.ok(Math.abs(data.windows[5].pricePct - 1) < 1e-9);
  assert.ok(Math.abs(data.windows[1].pricePct - 1) < 1e-9);
  assert.equal(data.windows[0.5], undefined);
  assert.equal(candleContext(candles.filter(bar => bar[0] !== now - 4 * minute), now).windows[5].net, null);
  assert.equal(candleContext(candles.slice(0, -2), now), null);
});

test('uses open interest quantity and exact historic spacing', () => {
  const data = interestContext(interest, 'BTCUSDT', now);
  assert.ok(Math.abs(data.windows[15] + 5) < 1e-9);
  assert.equal(data.windows[5], null);
  assert.equal(data.windows[1], null);
  assert.equal(data.windows[0.5], null);
  assert.equal(interestContext(interest, 'ETHUSDT', now), null);
  assert.equal(interestContext(interest, 'BTCUSDT', now + 16 * minute), null);
});

test('uses the latest valid account split for the requested pair', () => {
  const split = (symbol, timestamp, longAccount, shortAccount) => ({symbol, timestamp, longAccount, shortAccount});
  const rows = [
    split('BTCUSDT', now - 5 * minute, '0.625', '0.375'),
    split('ETHUSDT', now, '0.4375', '0.5625'),
    split('BTCUSDT', now - 10 * minute, '0.6', '0.4'),
    split('BTCUSDT', now, '0.9', '0.2'),
    split('BTCUSDT', now + minute, '0.5', '0.5'),
  ];
  assert.deepEqual(accountRatioContext(rows, 'BTCUSDT', now), {asOf: now - 5 * minute, longPct: 62.5, shortPct: 37.5});
  assert.deepEqual(accountRatioContext(rows, 'ETHUSDT', now), {asOf: now, longPct: 43.75, shortPct: 56.25});
  assert.equal(accountRatioContext(rows, 'BTCUSDT', now + 21 * minute), null);
  assert.equal(accountRatioContext(rows, 'SOLUSDT', now), null);
});

test('ranks eligible USDT pairs and reports actual breadth coverage', () => {
  const symbols = breadthUniverse([
    {symbol: 'USDCUSDT', quoteVolume: '500'}, {symbol: 'ABCUPUSDT', quoteVolume: '400'},
    {symbol: 'BTCUSDT', quoteVolume: '100'}, {symbol: 'ETHUSDT', quoteVolume: '200'},
    {symbol: 'SOLUSDT', quoteVolume: '70'}, {symbol: 'XRPUSDT', quoteVolume: '60'},
  ]);
  assert.deepEqual(symbols, ['ETHUSDT', 'BTCUSDT', 'SOLUSDT', 'XRPUSDT']);
  const ticker = (symbol, priceChangePercent, closeTime = now) => ({symbol, priceChangePercent, closeTime});
  assert.deepEqual(countBreadth([
    ticker('BTCUSDT', '1'), ticker('BTCUSDT', '-1'), ticker('ETHUSDT', '-1'),
    ticker('SOLUSDT', '0'), ticker('XRPUSDT', '0', now - 3 * minute), ticker('USDCUSDT', '1'),
  ], symbols, now), {up: 1, down: 1, flat: 1, covered: 3, target: 50, asOf: now});
});

test('decodes reported executed liquidation size and side', () => {
  const order = {s: 'BTCUSDT', S: 'SELL', T: now, z: '2', ap: '50000', q: '3', p: '60000'};
  const event = o => ({data: {e: 'forceOrder', o}});
  assert.deepEqual(reportedLiquidation(event(order)), {symbol: 'BTC', side: 'long', amount: 100000, time: now});
  assert.equal(reportedLiquidation(event({...order, S: 'BUY'})).side, 'short');
  assert.equal(reportedLiquidation(event({...order, z: '0'})), null);
});

test('combines independent sources even when one upstream request fails', async () => {
  const urls = [];
  const service = createMarketContextService({clock: () => now, fetcher: async url => {
    urls.push(url);
    if (url.includes('/api/v3/klines')) return Response.json(candles);
    if (url.includes('/api/v3/ticker/24hr?symbol=BTCUSDT')) {
      return Response.json({symbol: 'BTCUSDT', volume: '200', quoteVolume: '12500000.10', closeTime: now});
    }
    if (url.includes('/fapi/v1/klines')) return new Response(null, {status: 503});
    if (url.includes('/futures/data/openInterestHist')) return Response.json(interest);
    if (url.includes('/globalLongShortAccountRatio?symbol=BTCUSDT&period=5m&limit=3')) {
      return Response.json([{symbol: 'BTCUSDT', longAccount: '0.6', shortAccount: '0.4', timestamp: now}]);
    }
    if (url.includes('/fapi/v1/premiumIndex')) return Response.json({symbol: 'BTCUSDT', lastFundingRate: '.0001', time: now});
    throw Error(url);
  }});
  const [data, simultaneous] = await Promise.all([service.market('BTC'), service.market('BTC')]);
  assert.equal(data, simultaneous);
  assert.equal(data.spot.windows[15].net, 3000);
  assert.equal(data.futures, null);
  assert.equal(data.funding.ratePct, .01);
  assert.deepEqual(data.accountRatio, {asOf: now, longPct: 60, shortPct: 40});
  assert.deepEqual(data.volume24h, {quoteVolume: 12500000.10, asOf: now});
  assert.equal(urls.length, 6);
});

test('describes price and flow with cautious liquidation attribution', () => {
  assert.match(describeMarket({price: 1, spot: -1, futures: 10, interest: 1}), /Spot trade flow did not confirm/);
  assert.match(describeMarket({price: 1, spot: 1, futures: 10, interest: -1, liquidations: {short: 100, long: 10}}), /may have contributed/);
  assert.match(describeMarket({price: null, spot: 1, futures: 10, interest: 1}), /Waiting/);
});

test('calculates 30-second price and flow from isolated, deduplicated trade windows', () => {
  const window = createTradeWindows();
  const add = (a, time, price, maker = false, symbol = 'BTCUSDT') => {
    window.ingest({e: 'aggTrade', a, s: symbol, T: time, p: price, q: '2', m: maker}, time);
  };

  add(1, now - 31_000, '50');
  add(2, now - 30_000, '100');
  add(3, now - 500, '105', true);
  add(3, now - 500, '500', true);
  add(4, now, '90');
  add(1, now - 200, '250', false, 'ETHUSDT');

  assert.equal(window.read('BTC', now - 2_000).net, null);
  const btc = window.read('BTC', now);
  assert.equal(btc.net, -10);
  assert.ok(Math.abs(btc.pricePct - 5) < 1e-9);
  assert.equal(window.read('ETH', now).net, null);
  assert.equal(window.read('BTC', now + minute).net, null);
  window.reset();
  assert.deepEqual(window.read('BTC', now), {observedMs: 0, net: null, pricePct: null});
});

test('aligns 30-second liquidation totals independently of the completed 1m window', () => {
  const samples = createLiquidationSamples();
  const connectedAt = now - minute;
  const add = (time, side, size) => samples.ingest({e: 'forceOrder',
    o: {s: 'BTCUSDT', T: time, S: side, z: size, ap: '100'}}, now + 10_000, connectedAt);

  add(now - 20_001, 'SELL', '2');
  add(now - 20_000, 'SELL', '3');
  add(now + 9_999, 'BUY', '5');
  add(now + 10_000, 'BUY', '7');

  const data = samples.read('BTC', now + 10_000, connectedAt);
  assert.equal(data.asOf, now);
  assert.equal(data.short.asOf, now + 10_000);
  assert.deepEqual(data.windows[1], {long: 500, short: 0});
  assert.deepEqual(data.short.amounts, {long: 300, short: 500});
  assert.deepEqual(samples.read('BTC', now, null), {connected: false});
});

test('interprets short-window flow without an open-interest snapshot', () => {
  assert.equal(describeMarket({price: 1, spot: 10, futures: -1, interest: null, compareInterest: false}),
    'Spot price rose with spot net buying. Perpetual trade flow did not confirm that pressure.');
});

test('live trades show partial values immediately and include the in-progress second', () => {
  const trades = createTradeWindows();
  const add = (a, time, price, maker = false) => trades.ingest({
    e: 'aggTrade', a, s: 'BTCUSDT', T: time, p: price, q: '1', m: maker,
  }, time);

  assert.deepEqual(trades.read('BTC', now - minute, {live: true}), {
    observedMs: 0, net: null, pricePct: null,
  });
  add(1, now - minute, '50');
  assert.deepEqual(trades.read('BTC', now - minute + 250, {live: true}), {
    observedMs: 250, net: 50, pricePct: 0,
  });
  assert.equal(trades.read('BTC', now - minute + 1_000).net, null);

  add(2, now - 59_000, '100');
  add(3, now - 500, '105', true);
  add(4, now + 250, '110');

  const live = trades.read('BTC', now + 500, {live: true});
  assert.equal(live.net, 105);
  assert.ok(Math.abs(live.pricePct - 10) < 1e-9);
  assert.equal(trades.read('BTC', now).net, -105);
  assert.equal(trades.read('ETH', now + 500, {live: true}).net, null);
  assert.equal(trades.read('BTC', now + minute, {live: true}).net, null);
  trades.reset();
  assert.equal(trades.read('BTC', now + 500, {live: true}).net, null);
  add(1, now + minute, '120', true);
  assert.deepEqual(trades.read('BTC', now + minute + 500, {live: true}), {
    observedMs: 500, net: -120, pricePct: 0,
  });
});

test('live liquidations include the same in-progress second and expose connection coverage', () => {
  const samples = createLiquidationSamples();
  const connectedAt = now - minute;
  for (const time of [connectedAt, now - 59_000, now + 250]) {
    samples.ingest({e: 'forceOrder', o: {
      s: 'BTCUSDT', T: time, S: 'BUY', z: '1', ap: '100',
    }}, time, connectedAt);
  }

  assert.deepEqual(samples.readLive('BTC', now + 500, connectedAt), {
    observedMs: 60_500, amounts: {long: 0, short: 200},
  });
  assert.deepEqual(samples.read('BTC', now + 500, connectedAt).windows[1], {long: 0, short: 200});
  assert.equal(samples.readLive('BTC', now + 500, null), null);
});

test('opens catalog markets with matching feeds and keeps Spot-only metrics available', async () => {
  const requests = [];
  const service = createMarketContextService({clock: () => now, fetcher: async url => {
    const request = new URL(url);
    requests.push(request);
    if (request.pathname.endsWith('/exchangeInfo')) return Response.json({symbols: [
      {symbol: 'DOGEUSDT', status: 'TRADING', quoteAsset: 'USDT', contractType: 'PERPETUAL'},
    ]});
    const symbol = request.searchParams.get('symbol');
    if (request.pathname.endsWith('/klines')) return Response.json(candles);
    if (request.pathname.endsWith('/ticker/24hr')) {
      return Response.json({symbol, quoteVolume: symbol === 'DOGEUSDT' ? '250000' : '0', closeTime: now});
    }
    if (request.pathname.endsWith('/premiumIndex')) return Response.json({symbol, lastFundingRate: '.0002', time: now});
    return Response.json([]);
  }});
  const streams = new Map();
  const startedAt = Date.now() - 60_000;
  const plugin = marketContextPlugin({
    service, catalog: async () => ({symbols: ['DOGE', 'SPOTONLY'], stale: false}),
    createFeed(url, handlers) {
      streams.set(url, handlers);
      return {connectedAt: startedAt, start() {}, close: handlers.onClose};
    },
  });
  const httpServer = new EventEmitter();
  let handler;
  plugin.configureServer({httpServer, middlewares: {use(_path, route) { handler = route; }}});
  const get = async query => {
    let body;
    const response = {setHeader() {}, end(value) { body = JSON.parse(value); }};
    await handler({method: 'GET', url: '/?' + query}, response);
    return {status: response.statusCode, body};
  };

  try {
    assert.equal((await get('symbol=UNKNOWN')).status, 404);
    const doge = await get('symbol=DOGE');
    assert.equal(doge.status, 200);
    assert.equal(doge.body.symbol, 'DOGE');
    assert.equal(doge.body.futuresStatus, 'supported');
    assert.equal(doge.body.funding.ratePct, .02);
    assert.deepEqual(doge.body.volume24h, {quoteVolume: 250000, asOf: now});
    const dogeFutures = [...streams].find(([url]) => url.endsWith('dogeusdt@aggTrade/dogeusdt@forceOrder'))[1];
    const time = Date.now();
    dogeFutures.onMessage({e: 'forceOrder', o: {
      s: 'DOGEUSDT', T: time, S: 'BUY', z: '5', ap: '2',
    }}, time, startedAt);
    const dogeLive = await get('symbol=DOGE&window=live');
    assert.deepEqual(dogeLive.body.liquidations.amounts, {long: 0, short: 10});

    const spotOnly = await get('symbol=SPOTONLY');
    assert.equal(spotOnly.status, 200);
    assert.equal(spotOnly.body.futuresStatus, 'unsupported');
    assert.equal(spotOnly.body.spot.windows[15].net, 3000);
    assert.deepEqual(spotOnly.body.volume24h, {quoteVolume: 0, asOf: now});
    const spotFeed = [...streams].find(([url]) => url.endsWith('spotonlyusdt@aggTrade'))[1];
    spotFeed.onMessage({e: 'aggTrade', s: 'SPOTONLYUSDT', a: 1, T: time, p: '3', q: '2', m: false}, time);
    const spotLive = await get('symbol=SPOTONLY&window=live');
    assert.equal(spotLive.body.spot.net, 6);
    assert.equal(spotLive.body.futures, null);
    assert.equal(spotLive.body.liquidations, null);
    assert.deepEqual(requests.filter(url => url.searchParams.get('symbol') === 'SPOTONLYUSDT')
      .map(url => url.pathname).sort(), ['/api/v3/klines', '/api/v3/ticker/24hr']);
  } finally {
    httpServer.emit('close');
  }
});
