import {loadEnv} from 'vite';
import {FUTURES_MARKET, fetchBinanceMarket} from './binance-market-data.mjs';
import {binanceLiquidationModel, coinGeckoModel, coinMarketCapMap, mergeLiquidationSources, strongestLiquidationLevels} from './liquidation-provider-model.mjs';

const WHALE_POSITIONS_URL = 'https://open-api-v4.coinglass.com/api/hyperliquid/whale-position';
const REFRESH_MS = 60_000;
const CMC_BASE = 'https://api.coinmarketcap.com/data-api/v3/liquidations/map';
const GECKO_BASE = 'https://www.coingecko.com/liquidation_heatmap/binance';
const BINANCE_INTEREST = {...FUTURES_MARKET, prefix: '/futures/data'};
const GECKO_SYMBOLS = new Set(['BTC', 'ETH', 'SOL', 'BNB', 'XRP']);
const MAX_BATCH = 6;
const MAP_CACHE_MS = 5 * 60_000;
const MAX_AGE_MS = 10 * 60_000;

export function summarizeWhaleLiquidations(positions, now) {
  const maps = new Map();
  for (const position of positions) {
    const {symbol, position_size: size, mark_price: mark, liq_price: price,
      position_value_usd: usd, update_time: updatedAt} = position ?? {};
    if (typeof symbol !== 'string' || !/^[A-Z0-9]{1,20}$/.test(symbol) ||
        !Number.isFinite(updatedAt) || updatedAt < now - MAX_AGE_MS || updatedAt > now + REFRESH_MS ||
        ![price, usd, mark, size].every(Number.isFinite) || price <= 0 || usd <= 0 || mark <= 0 || size === 0) continue;
    const side = size > 0 ? 'long' : 'short';
    if (side === 'long' ? price >= mark : price <= mark) continue;

    if (!maps.has(symbol)) maps.set(symbol, {source: 'CoinGlass whales', mark, updatedAt, levels: []});
    const map = maps.get(symbol);
    if (updatedAt > map.updatedAt) Object.assign(map, {mark, updatedAt});
    map.levels.push({price, usd, side});
  }
  return maps;
}

export function createLiquidationComparisonService({key, fetcher = fetch, clock = Date.now} = {}) {
  let pending;
  let cached;
  let refreshAt = 0;

  async function refresh() {
    try {
      const response = await fetcher(WHALE_POSITIONS_URL, {
        headers: {Accept: 'application/json', 'CG-API-KEY': key},
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 401 || response.status === 403) {
        return {status: 'access', rows: []};
      }
      if (response.status === 429) {
        const now = clock();
        const retryAfter = response.headers.get('retry-after');
        const seconds = Number(retryAfter);
        const retryTime = Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(retryAfter);
        if (Number.isFinite(retryTime)) refreshAt = Math.max(refreshAt, retryTime);
        return {status: 'limited', rows: []};
      }
      if (!response.ok) return {status: 'unavailable', rows: []};
      const sourceDate = Date.parse(response.headers.get('date'));
      const age = Number(response.headers.get('age')) * 1000;
      const sourceNow = Number.isFinite(sourceDate) ? sourceDate + (Number.isFinite(age) ? Math.max(age, 0) : 0) : clock();
      const body = await response.json();
      const code = String(body?.code);
      if (code === '401' || code === '403') return {status: 'access', rows: []};
      if (code === '429') return {status: 'limited', rows: []};
      if (code !== '0' || !Array.isArray(body?.data)) return {status: 'unavailable', rows: []};
      return {status: 'ready', rows: summarizeWhaleLiquidations(body.data, sourceNow)};
    } catch {
      return {status: 'unavailable', rows: []};
    }
  }

  return async function load() {
    if (!key) return {status: 'setup', rows: []};
    if (pending) return pending;
    if (cached && clock() < refreshAt) return cached;
    refreshAt = clock() + REFRESH_MS;
    pending = refresh().then(result => {
      cached = result;
      return result;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}

export function createProviderTotalsService({key, fetcher = fetch, clock = Date.now} = {}) {
  const cache = new Map();
  const loadGlass = createLiquidationComparisonService({key, fetcher, clock});
  let cmcRetryAt = 0;
  let geckoRetryAt = 0;

  function cached(id, duration, load) {
    const now = clock();
    const previous = cache.get(id);
    if (previous?.pending || previous?.expiresAt > now) return previous.result;
    for (const [entryId, entry] of cache) {
      if (!entry.pending && entry.expiresAt <= now) cache.delete(entryId);
    }
    const entry = {pending: true};
    entry.result = Promise.resolve().then(load).catch(() => null).then(result => {
      entry.pending = false;
      entry.expiresAt = clock() + (result ? duration : REFRESH_MS);
      return result;
    });
    cache.set(id, entry);
    return entry.result;
  }

  async function read(url, timeout = 8_000) {
    const response = await fetcher(url, {headers: {Accept: 'application/json'}, signal: AbortSignal.timeout(timeout)});
    if (response.status === 429 || response.status === 418) {
      const header = response.headers.get('retry-after');
      const seconds = Number(header);
      const retryAt = Math.max(clock() + REFRESH_MS,
        Number.isFinite(seconds) ? clock() + seconds * 1000 : Date.parse(header) || 0);
      if (url.startsWith(CMC_BASE)) cmcRetryAt = retryAt;
      else geckoRetryAt = retryAt;
    }
    if (response.status === 403 && url.startsWith(GECKO_BASE)) geckoRetryAt = clock() + REFRESH_MS;
    if (!response.ok) return null;
    const date = Date.parse(response.headers.get('date'));
    const age = Number(response.headers.get('age'));
    const sourceNow = Number.isFinite(date) ? date + (Number.isFinite(age) ? Math.max(0, age) * 1000 : 0) : clock();
    return {data: await response.json(), sourceNow};
  }

  function cmcSymbols() {
    return cached('cmc-symbols', 60 * 60_000, async () => {
      const response = await read(CMC_BASE + '/scope/list');
      if (!Array.isArray(response?.data?.data)) return null;
      const ids = new Map();
      for (const {coin, baseId, subExchange} of response.data.data) {
        if (subExchange !== 'native' || typeof coin?.symbol !== 'string' || !Number.isSafeInteger(baseId)) continue;
        const previous = ids.get(coin.symbol);
        ids.set(coin.symbol, previous === undefined || previous === baseId ? baseId : null);
      }
      return ids;
    });
  }

  async function cmc(symbol) {
    if (clock() < cmcRetryAt) return null;
    const id = (await cmcSymbols())?.get(symbol);
    if (!id) return null;
    return cached('cmc:' + symbol, MAP_CACHE_MS, async () => {
      const query = new URLSearchParams({exchangeId: '8112', baseId: String(id), scope: 'token', convertId: '2781'});
      const response = await read(CMC_BASE + '/latest?' + query);
      return coinMarketCapMap(response?.data?.data, symbol, id, response?.sourceNow);
    });
  }

  function gecko(symbol) {
    if (!GECKO_SYMBOLS.has(symbol) || clock() < geckoRetryAt) return null;
    return cached('gecko:' + symbol, MAP_CACHE_MS, async () => {
      // The chart uses five-minute updates. Request only the recent window needed for this model.
      const since = Math.floor(clock() / 300_000) * 300_000 - 25 * 60 * 60_000;
      const url = GECKO_BASE + '/' + symbol + 'USDT';
      const response = await read(url + '?since=' + since, 5_000);
      if (!response) return null;
      const map = coinGeckoModel(response.data, response.sourceNow);
      if (map) return map;
      const full = await read(url, 5_000);
      return coinGeckoModel(full?.data, full?.sourceNow);
    });
  }

  async function futuresModel(symbol) {
    if (!GECKO_SYMBOLS.has(symbol)) return null;
    const primary = await gecko(symbol);
    if (primary) return primary;
    return cached('binance:' + symbol, MAP_CACHE_MS, async () => {
      const pair = symbol + 'USDT';
      const params = 'symbol=' + pair + '&limit=289';
      const options = {fetcher, clock, timeout: 9_000};
      const [candles, interest] = await Promise.all([
        fetchBinanceMarket(FUTURES_MARKET, '/markPriceKlines?' + params + '&interval=5m', options),
        fetchBinanceMarket(BINANCE_INTEREST, '/openInterestHist?' + params + '&period=5m', options),
      ]);
      return binanceLiquidationModel(candles, interest, pair, clock());
    });
  }

  return async (symbols, {includeWhaleRows = false} = {}) => {
    const glassPromise = loadGlass();
    return Promise.all(symbols.map(async symbol => {
      const [geckoMap, cmcMap, glass] = await Promise.all([futuresModel(symbol), cmc(symbol), glassPromise]);
      const glassMap = glass.status === 'ready' ? glass.rows.get(symbol) : null;
      const total = mergeLiquidationSources(geckoMap, cmcMap, glassMap);
      const providers = {
        cmc: cmcMap ? strongestLiquidationLevels(cmcMap) : {status: 'unavailable'},
        gecko: geckoMap ? {...strongestLiquidationLevels(geckoMap), name: geckoMap.source}
          : {status: GECKO_SYMBOLS.has(symbol) ? 'unavailable' : 'unsupported'},
        glass: glassMap ? strongestLiquidationLevels(glassMap)
          : {status: glass.status === 'ready' ? 'noPositions' : glass.status},
      };
      if (includeWhaleRows && glassMap) {
        providers.glass.rows = glassMap.levels.map(level => ({
          ...level,
          distancePct: Math.abs(level.price - glassMap.mark) / glassMap.mark * 100,
        })).sort((a, b) => a.distancePct - b.distancePct || b.usd - a.usd);
      }
      return {symbol, ...total, providers, status: total ? 'ready' : 'unavailable'};
    }));
  };
}

export function liquidationComparisonPlugin() {
  function attach(server) {
    const env = loadEnv(server.config.mode, server.config.envDir || server.config.root, '');
    const key = (process.env.COINGLASS_API_KEY || env.COINGLASS_API_KEY || '').trim();
    const load = createProviderTotalsService({key});
    server.middlewares.use('/api/liquidation-comparison', async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      if (req.method !== 'GET') {
        res.statusCode = 405;
        res.setHeader('Allow', 'GET');
        res.end(JSON.stringify({error: 'Method not allowed'}));
        return;
      }
      const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const symbols = [...new Set(params.getAll('symbol'))];
      if (!symbols.length || symbols.length > MAX_BATCH || symbols.some(symbol => !/^[\p{L}0-9]{1,40}$/u.test(symbol))) {
        res.statusCode = 400;
        res.end(JSON.stringify({error: 'Invalid symbols'}));
        return;
      }
      res.end(JSON.stringify({rows: await load(symbols, {includeWhaleRows: params.get('includeWhaleRows') === '1'})}));
    });
  }
  return {name: 'liquidation-comparison', configureServer: attach, configurePreviewServer: attach};
}
