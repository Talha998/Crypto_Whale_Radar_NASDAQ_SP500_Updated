import {fetchBinanceMarket, FUTURES_MARKET} from './binance-market-data.mjs';
import {CANDLE_MS, ENTRY_BATCH_SIZE, lastClosedAt} from './src/netflow/entrySetup.js';

export function parseClosedCandles(payload, now) {
  if (!Array.isArray(payload)) throw Error('Invalid Binance candle response');
  const cutoff = lastClosedAt(now);
  return payload.flatMap(raw => {
    if (!Array.isArray(raw) || raw.length < 11) return [];
    const [openTime, high, low, close, closeTime, quoteVolume, takerBuyQuote] =
      [raw[0], raw[2], raw[3], raw[4], raw[6], raw[7], raw[10]].map(Number);
    if (![openTime,high,low,close,closeTime,quoteVolume,takerBuyQuote].every(Number.isFinite) ||
        openTime % CANDLE_MS !== 0 || closeTime !== openTime + CANDLE_MS - 1 || closeTime > cutoff ||
        low <= 0 || high < close || close < low || quoteVolume <= 0 ||
        takerBuyQuote < 0 || takerBuyQuote > quoteVolume) return [];
    return [{high, low, close, closeTime, quoteVolume, takerBuyQuote}];
  }).sort((a,b) => a.closeTime - b.closeTime);
}

export function createEntryCandlesService({fetcher=fetch, clock=Date.now}={}) {
  const request = path => fetchBinanceMarket(FUTURES_MARKET, path, {fetcher,clock});
  let catalog, catalogExpires=0, catalogRequest;
  const cache = new Map();
  let cacheCandle;

  async function markets() {
    if (catalog && clock() < catalogExpires) return catalog;
    if (!catalogRequest) {
      catalogRequest = request('/exchangeInfo').then(body => {
        if (!Array.isArray(body.symbols)) throw Error('Invalid Futures market list');
        catalog = new Set(body.symbols.filter(item => item.status === 'TRADING' &&
          item.quoteAsset === 'USDT' && item.contractType === 'PERPETUAL').map(item => item.symbol));
        catalogExpires = clock() + 60 * 60_000;
        return catalog;
      }).finally(() => { catalogRequest = null; });
    }
    return catalogRequest;
  }

  return async symbols => {
    const active = await markets();
    const now = clock();
    const closedAt = lastClosedAt(now);
    if (closedAt !== cacheCandle) {
      cache.clear();
      cacheCandle = closedAt;
    }
    const rows = await Promise.all(symbols.map(async symbol => {
      const contract = symbol + 'USDT';
      if (!active.has(contract)) return {symbol, status:'unsupported'};
      const existing = cache.get(symbol);
      if (existing && now < existing.expires) return existing.result;
      const entry = {expires:Infinity};
      entry.result = request(`/klines?symbol=${contract}&interval=5m&limit=12`)
        .then(payload => {
          const candles = parseClosedCandles(payload, now);
          if (candles.at(-1)?.closeTime === closedAt) return {symbol, status:'ready', candles};
          entry.expires = clock() + 15_000;
          return {symbol, status:'unavailable'};
        }).catch(() => {
          entry.expires = clock() + 15_000;
          return {symbol, status:'unavailable'};
        });
      cache.set(symbol, entry);
      return entry.result;
    }));
    return {rows};
  };
}

export function futuresEntryCandlesPlugin() {
  function attach(server) {
    const service = createEntryCandlesService();
    server.middlewares.use('/api/entry-candles', async (req,res) => {
      function send(status, body) {
        res.statusCode = status;
        res.setHeader('Content-Type','application/json');
        res.setHeader('Cache-Control','no-store');
        res.end(JSON.stringify(body));
      }
      if (req.method !== 'GET') return send(405,{error:'Method not allowed'});
      const query = new URL(req.url,'http://localhost').searchParams;
      const symbols = [...new Set(query.getAll('symbol'))];
      if (!symbols.length || symbols.length > ENTRY_BATCH_SIZE || symbols.some(symbol => !/^[A-Z0-9]{1,20}$/.test(symbol))) {
        return send(400,{error:'Invalid symbols'});
      }
      try {
        return send(200,await service(symbols));
      } catch {
        return send(503,{error:'Futures candles unavailable'});
      }
    });
  }
  return {name:'futures-entry-candles', configureServer:attach, configurePreviewServer:attach};
}
