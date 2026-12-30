import {FUTURES_MARKET, fetchBinanceMarket} from './binance-market-data.mjs';
import {binanceLiquidationModel} from './liquidation-provider-model.mjs';

const FALLBACK_COINS = ['BTC', 'ETH'];
const CATALOG_TTL_MS = 5 * 60_000;
const HISTORY_TTL_MS = 2 * 60_000;
const MAX_BATCH = 8;
const BINANCE_DATA = {...FUTURES_MARKET, prefix: '/futures/data'};
const REFRESH_MS = 15_000;
const MAX_MARK_AGE_MS = 90_000;
export const NEAR_BAND_PCT = 2;

export function nearestBinanceLevels(map, mark, candles = [], bandPct = Infinity) {
  const band = mark * bandPct / 100;
  let highest = mark;
  let lowest = mark;

  // The OI series can lag the candles. Drop levels touched since the last modeled candle.
  for (const [start, , high, low] of candles) {
    if (!Number.isFinite(start) || start < map.updatedAt) continue;
    if (Number(high) > 0) highest = Math.max(highest, Number(high));
    if (Number(low) > 0) lowest = Math.min(lowest, Number(low));
  }

  const levels = new Map();
  for (const {side, price, entry, usd} of map.levels) {
    if (![price, entry, usd].every(value => Number.isFinite(value) && value > 0)) continue;
    const priceDistance = Math.abs(price - mark);
    if (priceDistance > band || (side !== 'long' && side !== 'short')) continue;
    if (side === 'long' ? price >= lowest : price <= highest) continue;
    const key = [side, price, entry].join(':');
    if (!levels.has(key)) {
      levels.set(key, {id: key, side, price, entry, distancePct: priceDistance / mark * 100, usd: 0});
    }
    levels.get(key).usd += usd;
  }
  return [...levels.values()].sort((a, b) => a.distancePct - b.distancePct || b.usd - a.usd);
}

export function summarizeNearbyLevels(rows) {
  const largest = {long: null, short: null};
  const totals = {long: {count: 0, usd: 0}, short: {count: 0, usd: 0}};
  let nearest = null;
  for (const row of rows) {
    totals[row.side].count += 1;
    totals[row.side].usd += row.usd;
    const previous = largest[row.side];
    if (!previous || row.usd > previous.usd ||
        (row.usd === previous.usd && row.distancePct < previous.distancePct)) largest[row.side] = row;
    if (!nearest || row.distancePct < nearest.distancePct ||
        (row.distancePct === nearest.distancePct && row.usd > nearest.usd)) nearest = row;
  }
  const difference = (largest.short?.usd ?? 0) - (largest.long?.usd ?? 0);
  return {
    largest, nearest, totals,
    bias: !nearest ? null : difference > 0 ? 'up' : difference < 0 ? 'down' : 'balanced',
  };
}

export function activeUsdtPerpetualCoins(info) {
  if (!Array.isArray(info?.symbols)) throw new Error('Invalid Binance contract catalog.');
  const coins = new Set();
  for (const row of info.symbols) {
    if (row?.status !== 'TRADING' || row.contractType !== 'PERPETUAL' ||
        row.quoteAsset !== 'USDT' || typeof row.symbol !== 'string' ||
        !row.symbol.endsWith('USDT') || row.symbol.length <= 4) continue;
    coins.add(row.symbol.slice(0, -4));
  }
  if (!coins.size) throw new Error('Binance contract catalog is empty.');
  return [...coins].sort((a, b) => a.localeCompare(b));
}

export function createBinanceNearbyService({fetcher = fetch, clock = Date.now} = {}) {
  const cache = new Map();
  let knownCoins;

  function cached(key, ttl, read) {
    const previous = cache.get(key);
    if (previous && (previous.pending || previous.expiresAt > clock())) return previous.promise;
    const entry = {pending: true};
    entry.promise = Promise.resolve().then(read).then(value => {
      entry.expiresAt = clock() + ttl;
      return value;
    }, error => {
      entry.expiresAt = clock() + REFRESH_MS;
      throw error;
    }).finally(() => { entry.pending = false; });
    cache.set(key, entry);
    return entry.promise;
  }

  function market(marketType, path) {
    return fetchBinanceMarket(marketType, path, {fetcher, clock, timeout: 8_000});
  }

  function catalog() {
    return cached('catalog', CATALOG_TTL_MS, async () => {
      try {
        knownCoins = activeUsdtPerpetualCoins(await market(FUTURES_MARKET, '/exchangeInfo'));
        return {coins: knownCoins, status: 'ready'};
      } catch {
        return {coins: knownCoins ?? FALLBACK_COINS, status: 'fallback'};
      }
    });
  }

  function loadCoin(coin, nearbyOnly) {
    const scope = nearbyOnly ? 'nearby' : 'all';
    return cached('snapshot:' + scope + ':' + coin, REFRESH_MS, async () => {
      const symbol = coin + 'USDT';
      const query = '?' + new URLSearchParams({symbol});
      const [tickerResult, historyResult] = await Promise.allSettled([
        cached('mark:' + coin, REFRESH_MS, () => market(FUTURES_MARKET, '/premiumIndex' + query)),
        cached('history:' + coin, HISTORY_TTL_MS, () => Promise.all([
          market(FUTURES_MARKET, '/markPriceKlines' + query + '&interval=5m&limit=289'),
          market(BINANCE_DATA, '/openInterestHist' + query + '&period=5m&limit=289'),
        ])),
      ]);
      const ticker = tickerResult.value;
      const [candles, interest] = historyResult.value ?? [];
      const now = clock();
      const mark = Number(ticker?.markPrice);
      const markTime = ticker?.time;
      if (ticker?.symbol !== symbol || !Number.isFinite(mark) || mark <= 0 ||
          !Number.isFinite(markTime) || markTime < now - MAX_MARK_AGE_MS || markTime > now + 60_000) {
        return {coin, status: 'markUnavailable', rows: []};
      }
      const map = binanceLiquidationModel(candles, interest, symbol, now, {includeSmallLevels: !nearbyOnly});
      if (!map) return {coin, status: 'modelUnavailable', mark, markTime, rows: []};
      const rows = nearestBinanceLevels(map, mark, candles.filter(Array.isArray),
        nearbyOnly ? NEAR_BAND_PCT : Infinity);
      return {
        coin, status: 'ready', mark, markTime, modelTime: map.updatedAt,
        rows, summary: summarizeNearbyLevels(rows),
      };
    });
  }

  async function load(requested = ['BTC'], {nearbyOnly = false} = {}) {
    const {coins} = await catalog();
    const supported = new Set(coins);
    return {
      bandPct: nearbyOnly ? NEAR_BAND_PCT : null,
      coins: await Promise.all(requested.map(coin => supported.has(coin)
        ? loadCoin(coin, nearbyOnly) : {coin, status: 'unsupported', rows: []})),
    };
  }

  return {catalog, load};
}

export function positionClustersPlugin() {
  function attach(server) {
    const {catalog, load} = createBinanceNearbyService();

    function route(path, handler) {
      server.middlewares.use(path, async (req, res) => {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        if (req.method !== 'GET') {
          res.statusCode = 405;
          res.setHeader('Allow', 'GET');
          res.end(JSON.stringify({error: 'Method not allowed'}));
          return;
        }
        try {
          const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
          const symbols = [...new Set(params.getAll('symbol'))];
          if (symbols.length > MAX_BATCH || symbols.some(symbol => !symbol || symbol.length > 40)) {
            res.statusCode = 400;
            res.end(JSON.stringify({error: 'Invalid symbols'}));
            return;
          }
          res.end(JSON.stringify(await handler(symbols)));
        } catch {
          res.statusCode = 502;
          res.end(JSON.stringify({error: 'Binance Futures data unavailable'}));
        }
      });
    }

    route('/api/binance-futures-coins', catalog);
    route('/api/position-clusters', symbols => load(symbols.length ? symbols : undefined));
    route('/api/binance-nearby-totals', async symbols => {
      const {coins} = await load(symbols, {nearbyOnly: true});
      return {rows: coins.map(({coin, status, summary}) => ({symbol: coin, status, totals: summary?.totals}))};
    });
  }
  return {name: 'binance-nearby-liquidation', configureServer: attach, configurePreviewServer: attach};
}
