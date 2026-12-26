import WebSocket from 'ws';
import {fetchBinanceMarket, FUTURES_MARKET, SPOT_MARKET} from './binance-market-data.mjs';
import {createSpotCatalog} from './spot-catalog-server.mjs';
import {COINS, candleFlow, finite} from './src/netflow/netflow.js';
import {LIVE_WINDOW_MS, MARKET_CONTEXT_WINDOWS, SHORT_WINDOW_MS} from './src/netflow/marketContext.js';

const SECOND = 1_000;
const MINUTE = 60_000;
const CANDLE_WINDOWS = MARKET_CONTEXT_WINDOWS.filter(minutes => minutes >= 1);
const INTEREST_PERIOD = 5;
const FUTURES_STATS_MARKET = {...FUTURES_MARKET, prefix: '/futures/data'};
const BREADTH_SIZE = 50;
const CASH_ASSETS = new Set('USDC FDUSD TUSD BUSD USDP DAI USDE USD1 PYUSD RLUSD USDS USDG UST USTC EUR EURI AEUR TRY BRL UAH PLN MXN ZAR GBP AUD'.split(' '));
const WARM_SYMBOLS = ['BTC', 'ETH'];
const MAX_MARKET_CACHE = 100;
const MAX_ACTIVE_MARKETS = 16;
const FEED_IDLE_MS = 2 * MINUTE;
const SPOT_STREAM_URL = 'wss://data-stream.binance.vision/stream?streams=';
const FUTURES_STREAM_URL = 'wss://fstream.binance.com/market/stream?streams=';

export function candleContext(payload, now) {
  if (!Array.isArray(payload)) return null;
  const boundary = Math.floor(now / MINUTE) * MINUTE;
  const bars = payload.filter(bar => Array.isArray(bar) && Number(bar[0]) < boundary);
  const close = finite(bars.find(bar => Number(bar[0]) === boundary - MINUTE)?.[4]);
  if (!(close > 0)) return null;
  return {
    asOf: boundary,
    windows: Object.fromEntries(CANDLE_WINDOWS.map(minutes => {
      const start = finite(bars.find(bar => Number(bar[0]) === boundary - minutes * MINUTE)?.[1]);
      return [minutes, {
        net: candleFlow(bars, minutes, boundary - MINUTE),
        pricePct: start > 0 ? (close / start - 1) * 100 : null,
      }];
    })),
  };
}

export function interestContext(payload, pair, now) {
  if (!Array.isArray(payload)) return null;
  const points = new Map();
  for (const row of payload) {
    const time = finite(row?.timestamp);
    const size = finite(row?.sumOpenInterest);
    if (row?.symbol === pair && time > 0 && time <= now && size > 0) points.set(time, size);
  }
  const asOf = Math.max(...points.keys());
  if (!points.size || now - asOf > 15 * MINUTE) return null;
  const latest = points.get(asOf);
  return {asOf, windows: Object.fromEntries(MARKET_CONTEXT_WINDOWS.map(minutes => {
    const earlier = minutes % INTEREST_PERIOD === 0 ? points.get(asOf - minutes * MINUTE) : null;
    return [minutes, earlier ? (latest / earlier - 1) * 100 : null];
  }))};
}

export function accountRatioContext(payload, pair, now) {
  if (!Array.isArray(payload)) return null;
  let latest = null;
  for (const row of payload) {
    if (row?.symbol !== pair) continue;
    const asOf = finite(row.timestamp);
    const long = finite(row.longAccount);
    const short = finite(row.shortAccount);
    if (!(asOf > 0) || asOf > now || now - asOf > 15 * MINUTE || asOf <= (latest?.asOf ?? 0)) continue;
    if (long === null || short === null || long < 0 || short < 0 || long > 1 || short > 1
      || Math.abs(long + short - 1) > 0.0002) continue;
    latest = {asOf, longPct: long * 100, shortPct: short * 100};
  }
  return latest;
}

function fundingContext(payload, pair, now) {
  const rate = finite(payload?.lastFundingRate);
  const asOf = finite(payload?.time);
  if (payload?.symbol !== pair || rate === null || !(asOf > 0) || Math.abs(now - asOf) > MINUTE) return null;
  return {ratePct: rate * 100, asOf};
}

export function breadthUniverse(payload) {
  if (!Array.isArray(payload)) throw Error('Invalid Binance ticker list');
  const ranked = payload.filter(row => /^[A-Z0-9]{2,20}USDT$/.test(row?.symbol)
    && !CASH_ASSETS.has(row.symbol.slice(0, -4))
    && !/(?:UP|DOWN|BULL|BEAR)USDT$/.test(row.symbol) && finite(row.quoteVolume) > 0)
    .sort((a, b) => Number(b.quoteVolume) - Number(a.quoteVolume) || a.symbol.localeCompare(b.symbol));
  return [...new Set(ranked.map(row => row.symbol))].slice(0, BREADTH_SIZE);
}

export function countBreadth(payload, symbols, now) {
  if (!Array.isArray(payload)) return null;
  const allowed = new Set(symbols);
  const result = {up: 0, down: 0, flat: 0, covered: 0, target: BREADTH_SIZE, asOf: null};
  for (const row of payload) {
    const change = finite(row?.priceChangePercent);
    const time = finite(row?.closeTime);
    if (change === null || !(time > 0) || Math.abs(now - time) > 2 * MINUTE || !allowed.delete(row.symbol)) continue;
    result[change > 0 ? 'up' : change < 0 ? 'down' : 'flat']++;
    result.covered++;
    result.asOf = result.asOf === null ? time : Math.min(result.asOf, time);
  }
  return result.covered ? result : null;
}

function cached(load, ttl, clock) {
  let result, expires = 0, pending;
  return () => {
    if (clock() < expires) return Promise.resolve(result);
    pending ??= Promise.resolve().then(load).catch(() => null).then(data => {
      result = data;
      expires = clock() + (data === null ? Math.min(ttl, 30_000) : ttl);
      return data;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}

export function createMarketContextService({fetcher = fetch, clock = Date.now} = {}) {
  const get = (market, path) => fetchBinanceMarket(market, path, {fetcher, clock, timeout: 5000});
  const universe = cached(async () => breadthUniverse(await get(SPOT_MARKET, '/ticker/24hr')), 10 * MINUTE, clock);
  const breadth = cached(async () => {
    const symbols = await universe();
    if (!symbols?.length) return null;
    const params = new URLSearchParams({symbols: JSON.stringify(symbols), windowSize: '15m'});
    return countBreadth(await get(SPOT_MARKET, '/ticker?' + params), symbols, clock());
  }, MINUTE, clock);
  const futuresCatalog = cached(async () => {
    const data = await get(FUTURES_MARKET, '/exchangeInfo');
    if (!Array.isArray(data?.symbols)) return null;
    return new Set(data.symbols.filter(item => item.status === 'TRADING'
      && item.quoteAsset === 'USDT' && item.contractType === 'PERPETUAL').map(item => item.symbol));
  }, 60 * MINUTE, clock);

  async function futuresStatus(symbol) {
    if (WARM_SYMBOLS.includes(symbol)) return 'supported';
    const pairs = await futuresCatalog();
    if (!pairs) return 'unavailable';
    return pairs.has(symbol + 'USDT') ? 'supported' : 'unsupported';
  }

  const markets = new Map();
  function market(symbol) {
    let load = markets.get(symbol);
    if (!load) {
      const pair = symbol + 'USDT';
      const queryPair = encodeURIComponent(pair);
      const klines = '/klines?symbol=' + queryPair + '&interval=1m&limit=62';
      const read = async (market, path, parse) => {
        try { return parse(await get(market, path), clock()); } catch { return null; }
      };
      load = cached(async () => {
        const [spot, status, volume24h] = await Promise.all([
          read(SPOT_MARKET, klines, candleContext),
          futuresStatus(symbol),
          read(SPOT_MARKET, '/ticker/24hr?symbol=' + queryPair, (ticker, now) => {
            const quoteVolume = finite(ticker?.quoteVolume);
            const asOf = finite(ticker?.closeTime);
            if (ticker?.symbol !== pair || quoteVolume === null || quoteVolume < 0
              || !(asOf > 0) || Math.abs(now - asOf) > 2 * MINUTE) return null;
            return {quoteVolume, asOf};
          }),
        ]);
        const [futures, interest, funding, accountRatio] = status === 'supported' ? await Promise.all([
          read(FUTURES_MARKET, klines, candleContext),
          read(FUTURES_STATS_MARKET, '/openInterestHist?symbol=' + queryPair + '&period=5m&limit=16',
            (data, now) => interestContext(data, pair, now)),
          read(FUTURES_MARKET, '/premiumIndex?symbol=' + queryPair, (data, now) => fundingContext(data, pair, now)),
          read(FUTURES_STATS_MARKET, '/globalLongShortAccountRatio?symbol=' + queryPair + '&period=5m&limit=3',
            (data, now) => accountRatioContext(data, pair, now)),
        ]) : [null, null, null, null];
        return {symbol, spot, futures, interest, funding, accountRatio, volume24h, futuresStatus: status};
      }, 20_000, clock);
    }
    markets.delete(symbol);
    markets.set(symbol, load);
    if (markets.size > MAX_MARKET_CACHE) markets.delete(markets.keys().next().value);
    return load();
  }
  return {breadth, market, futuresStatus};
}

export function reportedLiquidation(message) {
  const data = message?.data ?? message;
  const order = data?.o;
  const symbol = typeof order?.s === 'string' && order.s.endsWith('USDT') ? order.s.slice(0, -4) : '';
  const amount = finite(order?.z) * finite(order?.ap);
  const time = finite(order?.T);
  if (data?.e !== 'forceOrder' || !symbol || !Number.isFinite(amount) || !(amount > 0) || !(time > 0)
    || !(finite(order.z) > 0) || !(finite(order.ap) > 0) || !['SELL', 'BUY'].includes(order.S)) return null;
  return {symbol, side: order.S === 'SELL' ? 'long' : 'short', amount, time};
}

export function createTradeWindows(symbols = WARM_SYMBOLS) {
  const pairs = new Map(symbols.map(symbol => [symbol + 'USDT', {
    firstSeen: null, lastId: null, buckets: new Map(),
  }]));

  return {
    ingest(event, now) {
      const state = pairs.get(event?.s);
      if (!state || event.e !== 'aggTrade' || typeof event.m !== 'boolean'
        || !Number.isSafeInteger(event.a) || (state.lastId !== null && event.a <= state.lastId)) return;
      const price = finite(event.p), quantity = finite(event.q), time = finite(event.T);
      if (!(price > 0) || !(quantity > 0) || !Number.isFinite(price * quantity)
        || !(time > now - LIVE_WINDOW_MS - SECOND) || time > now + 5 * SECOND) return;

      state.firstSeen ??= now;
      state.lastId = event.a;
      const second = Math.floor(time / SECOND) * SECOND;
      let bar = state.buckets.get(second);
      if (!bar) {
        for (const at of state.buckets.keys()) {
          if (at < now - LIVE_WINDOW_MS - 2 * SECOND) state.buckets.delete(at);
        }
        bar = {open: price, openTime: time, close: price, closeTime: time, net: 0};
        state.buckets.set(second, bar);
      }
      if (time < bar.openTime) {
        bar.open = price;
        bar.openTime = time;
      }
      if (time >= bar.closeTime) {
        bar.close = price;
        bar.closeTime = time;
      }
      bar.net += (event.m ? -1 : 1) * price * quantity;
    },
    read(symbol, asOf, {live = false} = {}) {
      const state = pairs.get(symbol + 'USDT');
      const observedMs = state.firstSeen === null ? 0 : Math.max(0, asOf - state.firstSeen);
      const duration = live ? LIVE_WINDOW_MS : SHORT_WINDOW_MS;
      const end = live ? Math.floor(asOf / SECOND) * SECOND + SECOND : asOf;
      const start = end - duration;
      if (state.firstSeen === null || (!live && state.firstSeen > start)) {
        return {observedMs, net: null, pricePct: null};
      }

      let net = 0, first = null, last = null;
      for (let at = start; at < end; at += SECOND) {
        const bar = state.buckets.get(at);
        if (!bar) continue;
        first ??= bar;
        last = bar;
        net += bar.net;
      }
      return {observedMs, net: first ? net : null, pricePct: first ? (last.close / first.open - 1) * 100 : null};
    },
    reset() {
      for (const state of pairs.values()) {
        state.firstSeen = state.lastId = null;
        state.buckets.clear();
      }
    },
  };
}

function createSocketFeed(url, {onMessage, onClose}) {
  let socket, connectedAt = null, retry, heartbeat, stopped = false;

  function connect() {
    socket = new WebSocket(url, {handshakeTimeout: 8000});
    socket.on('error', () => socket.terminate());
    socket.on('open', () => {
      connectedAt = Date.now();
      let alive = true;
      socket.on('pong', () => { alive = true; });
      heartbeat = setInterval(() => {
        if (!alive) return socket.terminate();
        alive = false;
        socket.ping();
      }, 20_000);
      heartbeat.unref();
    });
    socket.on('message', raw => {
      if (connectedAt === null) return;
      try {
        const message = JSON.parse(raw.toString());
        onMessage(message.data ?? message, Date.now(), connectedAt);
      } catch { /* Ignore malformed exchange frames. */ }
    });
    socket.on('close', () => {
      connectedAt = null;
      clearInterval(heartbeat);
      onClose();
      if (!stopped) {
        retry = setTimeout(connect, 15_000);
        retry.unref();
      }
    });
  }

  return {
    start() { if (!socket && !stopped) connect(); },
    get connectedAt() { return connectedAt; },
    close() {
      stopped = true;
      clearTimeout(retry);
      clearInterval(heartbeat);
      socket?.terminate();
    },
  };
}

export function createLiquidationSamples(symbols = WARM_SYMBOLS) {
  const samples = new Map(symbols.map(symbol => [symbol, new Map()]));
  const maxWindowMs = Math.max(...CANDLE_WINDOWS) * MINUTE;
  let lastEventAt = null;

  function cutoff(now) {
    return Math.floor(now / MINUTE) * MINUTE - maxWindowMs;
  }

  function trim(buckets, now) {
    for (const second of buckets.keys()) if (second < cutoff(now)) buckets.delete(second);
  }

  function totals(buckets, end, duration) {
    const amounts = {long: 0, short: 0};
    for (const [second, value] of buckets) {
      if (second < end - duration || second >= end) continue;
      amounts.long += value.long;
      amounts.short += value.short;
    }
    return amounts;
  }

  return {
    readLive(symbol, now, connectedAt) {
      if (connectedAt === null) return null;
      const end = Math.floor(now / SECOND) * SECOND + SECOND;
      const buckets = samples.get(symbol);
      trim(buckets, now);
      return {observedMs: Math.max(0, now - connectedAt), amounts: totals(buckets, end, LIVE_WINDOW_MS)};
    },
    ingest(message, now, connectedAt) {
      const event = reportedLiquidation(message);
      if (!event || !samples.has(event.symbol) || event.time < connectedAt || event.time > now + 5000 || event.time < cutoff(now)) return;
      lastEventAt = now;
      const buckets = samples.get(event.symbol);
      trim(buckets, now);
      const second = Math.floor(event.time / SECOND) * SECOND;
      const bucket = buckets.get(second) ?? {long: 0, short: 0};
      bucket[event.side] += event.amount;
      buckets.set(second, bucket);
    },
    read(symbol, now, connectedAt) {
      if (connectedAt === null) return {connected: false};
      const buckets = samples.get(symbol);
      trim(buckets, now);
      const asOf = Math.floor(now / MINUTE) * MINUTE;
      const shortAsOf = Math.floor(now / SECOND) * SECOND;
      return {connected: true, observedMs: Math.max(0, asOf - connectedAt), asOf, lastEventAt,
        windows: Object.fromEntries(CANDLE_WINDOWS.map(minutes => [minutes, totals(buckets, asOf, minutes * MINUTE)])),
        short: {asOf: shortAsOf, observedMs: Math.max(0, shortAsOf - connectedAt),
          amounts: totals(buckets, shortAsOf, SHORT_WINDOW_MS)},
      };
    },
    reset() {
      lastEventAt = null;
      for (const buckets of samples.values()) buckets.clear();
    },
  };
}

export function marketContextPlugin({
  catalog = createSpotCatalog(), service = createMarketContextService(), createFeed = createSocketFeed,
} = {}) {
  function attach(server) {
    const markets = new Map();
    let closed = false;

    function closeMarket(symbol) {
      const market = markets.get(symbol);
      clearTimeout(market.idle);
      market.spotFeed.close();
      market.futuresFeed?.close();
      markets.delete(symbol);
    }

    function openMarket(symbol, futuresStatus) {
      const pair = encodeURIComponent(symbol.toLowerCase() + 'usdt');
      let market = markets.get(symbol);
      if (!market) {
        const spotTrades = createTradeWindows([symbol]);
        const spotFeed = createFeed(SPOT_STREAM_URL + pair + '@aggTrade', {
          onMessage: spotTrades.ingest,
          onClose: spotTrades.reset,
        });
        market = {spotTrades, spotFeed, futuresFeed: null};
        spotFeed.start();
      }
      if (futuresStatus === 'supported' && !market.futuresFeed) {
        const futuresTrades = createTradeWindows([symbol]);
        const liquidations = createLiquidationSamples([symbol]);
        const futuresFeed = createFeed(FUTURES_STREAM_URL + pair + '@aggTrade/' + pair + '@forceOrder', {
          onMessage(event, now, connectedAt) {
            if (event.e === 'aggTrade') futuresTrades.ingest(event, now);
            if (event.e === 'forceOrder') liquidations.ingest(event, now, connectedAt);
          },
          onClose() {
            futuresTrades.reset();
            liquidations.reset();
          },
        });
        Object.assign(market, {futuresTrades, liquidations, futuresFeed});
        futuresFeed.start();
      } else if (futuresStatus === 'unsupported' && market.futuresFeed) {
        market.futuresFeed.close();
        market.futuresFeed = null;
      }
      markets.delete(symbol);
      markets.set(symbol, market);
      if (!WARM_SYMBOLS.includes(symbol)) {
        clearTimeout(market.idle);
        market.idle = setTimeout(() => closeMarket(symbol), FEED_IDLE_MS);
        market.idle.unref();
      }
      if (markets.size > MAX_ACTIVE_MARKETS) {
        closeMarket([...markets.keys()].find(key => !WARM_SYMBOLS.includes(key)));
      }
      return market;
    }

    server.httpServer?.once('close', () => {
      closed = true;
      for (const symbol of markets.keys()) closeMarket(symbol);
    });
    server.middlewares.use('/api/market-context', async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json');
      const send = (status, body) => { res.statusCode = status; res.end(JSON.stringify(body)); };
      if (req.method !== 'GET') return send(405, {error: 'Method not allowed'});
      const params = new URL(req.url, 'http://localhost').searchParams;
      const symbol = params.get('symbol');
      if (symbol === null) return send(200, {breadth: await service.breadth()});
      if (!symbol || symbol.length > 64) return send(400, {error: 'Invalid market'});
      if (!COINS.includes(symbol)) {
        const {symbols, stale} = await catalog();
        if (!symbols.includes(symbol)) return stale
          ? send(503, {error: 'Spot market list unavailable'})
          : send(404, {error: 'Unsupported spot market'});
      }

      const futuresStatus = await service.futuresStatus(symbol);
      if (closed) return send(503, {error: 'Market context unavailable'});
      for (const warmSymbol of WARM_SYMBOLS) {
        if (!markets.has(warmSymbol)) openMarket(warmSymbol, 'supported');
      }
      const isLive = params.get('window') === 'live';
      openMarket(symbol, futuresStatus);
      const data = isLive ? null : await service.market(symbol);
      if (closed) return send(503, {error: 'Market context unavailable'});
      const {spotTrades, spotFeed, futuresTrades, futuresFeed, liquidations} =
        openMarket(symbol, data?.futuresStatus ?? futuresStatus);
      const now = Date.now();
      const asOf = isLive ? now : Math.floor(now / SECOND) * SECOND;
      const connectedAt = futuresFeed?.connectedAt ?? null;
      const trades = {
        asOf,
        spot: spotFeed.connectedAt === null ? null : spotTrades.read(symbol, asOf, {live: isLive}),
        futures: connectedAt === null ? null : futuresTrades.read(symbol, asOf, {live: isLive}),
      };
      if (isLive) return send(200, {...trades, futuresStatus,
        liquidations: liquidations?.readLive(symbol, now, connectedAt) ?? null});
      return send(200, {...data, short: trades,
        liquidations: liquidations?.read(symbol, now, connectedAt) ?? {connected: false}});
    });
  }
  return {name: 'market-context', configureServer: attach, configurePreviewServer: attach};
}
