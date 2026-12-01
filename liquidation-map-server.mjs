const MAP_URL = 'https://www.coinboss.com/api/liq-map';
import {COINS} from './src/netflow/netflow.js';
import {DAILY_MOVERS_PER_SIDE} from './src/netflow/coinThresholds.js';

const MAX_SYMBOLS = COINS.length + 2 * DAILY_MOVERS_PER_SIDE;
const CACHE_MS = 60_000;
const STALE_MS = 30 * 60_000;
const RETAIN_MS = 2 * 60 * 60_000;
const SOURCE_TIMEOUT_MS = 8_000;
const TIMESTAMP_TOLERANCE_MS = 60_000;

export function summarizeLiquidationMap(symbol, data, now) {
  const {currentPrice, binWidth, updatedAt, bins} = data ?? {};
  if (data?.success === false || !Array.isArray(bins)
      || !Number.isFinite(currentPrice) || currentPrice <= 0
      || !Number.isFinite(binWidth) || binWidth <= 0) {
    throw new Error('CoinBoss returned an invalid liquidation map.');
  }
  if (![symbol, symbol + 'USDT'].includes(data.symbol)) {
    throw new Error('CoinBoss returned a map for a different symbol.');
  }
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) {
    throw new Error('CoinBoss returned a map without a valid timestamp.');
  }
  if (updatedAt > now + TIMESTAMP_TOLERANCE_MS) {
    throw new Error('CoinBoss map timestamp is ahead of the response clock.');
  }

  const levels = {short: null, long: null};
  for (const bin of bins) {
    if (!Number.isFinite(bin?.price) || bin.price <= 0 || !Number.isFinite(bin.total) || bin.total <= 0) continue;
    const offset = bin.price - currentPrice;
    if (offset === 0 || bin.price < currentPrice * 0.98 || bin.price > currentPrice * 1.02) continue;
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

  async function request(symbol, range) {
    const url = new URL(MAP_URL);
    url.search = new URLSearchParams({symbol, range});

    let response;
    try {
      response = await fetcher(url, {
        headers: {Accept: 'application/json'},
        signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS),
      });
    } catch (error) {
      return {symbol, status: 'unavailable', reason: error.name === 'TimeoutError'
        ? 'CoinBoss request timed out.' : 'Could not connect to CoinBoss.'};
    }

    if (response.status === 404) return {symbol, status: 'unsupported'};
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after'));
      retryAt = Math.max(retryAt, clock() + Math.max(60, Number.isFinite(seconds) ? seconds : 0) * 1000);
      return {symbol, status: 'unavailable', reason: 'CoinBoss rate limit reached. Retrying automatically.'};
    }
    if (!response.ok) {
      return {
        symbol, status: 'unavailable',
        tryAlternate: response.status >= 500,
        reason: `CoinBoss returned HTTP ${response.status}.`,
      };
    }

    let data;
    try {
      data = await response.json();
    } catch (error) {
      return {
        symbol, status: 'unavailable',
        reason: error.name === 'TimeoutError' ? 'CoinBoss request timed out.' : 'CoinBoss response was not readable JSON.',
        tryAlternate: error.name !== 'TimeoutError',
      };
    }

    // Compare provider timestamps against the provider's clock, including HTTP cache age.
    const receivedAt = clock();
    const date = Date.parse(response.headers.get('date'));
    const age = Number(response.headers.get('age')) * 1000;
    const sourceNow = Number.isFinite(date) ? date + (Number.isFinite(age) ? Math.max(0, age) : 0) : receivedAt;
    try {
      const snapshot = summarizeLiquidationMap(symbol, data, sourceNow);
      const snapshotAge = Math.max(0, sourceNow - snapshot.updatedAt);
      return {...snapshot, range, retainUntil: receivedAt + RETAIN_MS - snapshotAge};
    } catch (error) {
      return {symbol, status: 'unavailable', reason: error.message, tryAlternate: true};
    }
  }

  async function refresh(symbol, previous) {
    const primary = clock() < retryAt
      ? {symbol, status: 'unavailable', reason: 'CoinBoss rate limit reached. Retrying automatically.'}
      : await request(symbol, '1d');
    if (primary.status === 'ready' || primary.status === 'unsupported') return primary;

    // The 7-day map uses the same units and bin schema. Its range is shown in the UI.
    const alternate = clock() >= retryAt &&
      (primary.status === 'stale' || primary.tryAlternate)
      ? await request(symbol, '7d')
      : null;
    if (alternate?.status === 'ready') return alternate;

    const now = clock();
    const latest = [primary, alternate, previous].reduce((best, row) =>
      row?.retainUntil > now && (!best || row.updatedAt > best.updatedAt) ? row : best, null);
    const reason = primary.reason || 'CoinBoss has not published a recent snapshot.';
    return latest ? {...latest, status: 'stale', reason} : {symbol, status: 'unavailable', reason};
  }

  return function load(symbol) {
    const now = clock();
    const existing = cache.get(symbol);
    if (existing && (existing.pending || existing.expires > now)) return existing.result;

    for (const [key, entry] of cache) {
      if (!entry.pending && entry.retainUntil <= now) cache.delete(key);
    }
    if (cache.size >= 512 && !cache.has(symbol)) {
      return Promise.resolve({symbol, status: 'unavailable', reason: 'Liquidation service busy. Retrying automatically.'});
    }

    const entry = {pending: true};
    entry.result = refresh(symbol, existing?.snapshot).then(row => {
      entry.pending = false;
      entry.snapshot = row.updatedAt ? row : undefined;
      entry.expires = clock() + CACHE_MS;
      entry.retainUntil = Math.max(entry.expires, row.retainUntil ?? 0);
      const {retainUntil, ...result} = row;
      return result;
    });
    cache.set(symbol, entry);
    return entry.result;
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
