const MAP_URL = 'https://www.coinboss.com/api/liq-map';
import {COINS} from './src/netflow/netflow.js';
import {DAILY_MOVERS_PER_SIDE} from './src/netflow/coinThresholds.js';

const MAX_SYMBOLS = COINS.length + 2 * DAILY_MOVERS_PER_SIDE;
const CACHE_MS = 60_000;
const STALE_MS = 30 * 60_000;

export function summarizeLiquidationMap(symbol, data, now) {
  const {currentPrice, binWidth, updatedAt, bins} = data ?? {};
  if (data?.success === false || ![symbol, symbol + 'USDT'].includes(data?.symbol)
      || !Number.isFinite(currentPrice) || currentPrice <= 0
      || !Number.isFinite(binWidth) || binWidth <= 0
      || !Number.isFinite(updatedAt) || updatedAt <= 0 || updatedAt > now + CACHE_MS
      || !Array.isArray(bins)) {
    throw new Error('Invalid liquidation map');
  }

  const levels = {short: null, long: null};
  for (const bin of bins) {
    if (!Number.isFinite(bin?.price) || bin.price <= 0 || !Number.isFinite(bin.total) || bin.total <= 0) continue;
    const offset = bin.price - currentPrice;
    if (offset === 0 || Math.abs(offset) > currentPrice * 0.02) continue;
    const side = offset > 0 ? 'short' : 'long';
    if (bin.side !== side) continue;
    const previous = levels[side];
    if (!previous || bin.total > previous.usd ||
        (bin.total === previous.usd && Math.abs(offset) < Math.abs(previous.price - currentPrice))) {
      levels[side] = {price: bin.price, usd: bin.total};
    }
  }

  return {symbol, status: now - updatedAt > STALE_MS ? 'stale' : 'ready', currentPrice, binWidth, updatedAt, levels};
}

export function createLiquidationMapService({fetcher = fetch, clock = Date.now} = {}) {
  const cache = new Map();
  let retryAt = 0;

  async function request(symbol) {
    const url = new URL(MAP_URL);
    url.search = new URLSearchParams({symbol, range: '1d'});
    const response = await fetcher(url, {signal: AbortSignal.timeout(15_000)});
    if (response.status === 404) return {symbol, status: 'unsupported'};
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after'));
      retryAt = clock() + Math.max(60, Number.isFinite(seconds) ? seconds : 0) * 1000;
    }
    if (!response.ok) throw new Error('Liquidation source unavailable');
    return summarizeLiquidationMap(symbol, await response.json(), clock());
  }

  return function load(symbol) {
    const now = clock();
    const existing = cache.get(symbol);
    if (existing && existing.expires > now) return existing.result;
    if (now < retryAt) return Promise.resolve({symbol, status: 'unavailable'});

    for (const [key, entry] of cache) {
      if (entry.expires <= now) cache.delete(key);
    }
    if (cache.size >= 512) return Promise.resolve({symbol, status: 'unavailable'});
    const result = request(symbol).catch(() => ({symbol, status: 'unavailable'}));
    cache.set(symbol, {expires: now + CACHE_MS, result});
    return result;
  };
}

export function liquidationMapPlugin() {
  function attach(server) {
    const load = createLiquidationMapService();

    server.middlewares.use('/api/liquidation-levels', async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      if (req.method !== 'GET') {
        res.statusCode = 405;
        res.setHeader('Allow', 'GET');
        res.end(JSON.stringify({error: 'Method not allowed'}));
        return;
      }

      const params = new URLSearchParams(req.url?.split('?')[1]);
      const symbols = [...new Set(params.getAll('symbol'))];
      if (symbols.length > MAX_SYMBOLS || symbols.some(symbol => !/^[A-Z0-9]{1,20}$/.test(symbol))) {
        res.statusCode = 400;
        res.end(JSON.stringify({error: 'Invalid symbols'}));
        return;
      }
      const rows = await Promise.all(symbols.map(load));
      res.end(JSON.stringify({rows}));
    });
  }

  return {name: 'estimated-liquidation-levels', configureServer: attach, configurePreviewServer: attach};
}
