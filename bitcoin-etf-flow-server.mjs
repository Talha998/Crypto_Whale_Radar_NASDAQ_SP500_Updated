const SOURCE_URL = 'https://www.coinboss.com/api/etf/flows?asset=BTC&days=30';
const REFRESH_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

export function parseBitcoinEtfFlow(payload) {
  const latest = payload?.latest;
  const date = latest?.date;
  if (payload?.success !== true || payload.asset !== 'BTC' || payload.unit !== 'million_usd'
      || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)
      || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date
      || !Number.isFinite(latest.flow)) {
    throw new Error('Invalid Bitcoin ETF flow data');
  }
  const end = Date.parse(date);
  const sessions = new Map();
  for (const row of Array.isArray(payload.data) ? payload.data : []) {
    if (typeof row?.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.date)) continue;
    const day = Date.parse(row.date);
    if (!Number.isFinite(day) || day > end || new Date(day).toISOString().slice(0, 10) !== row.date) continue;
    sessions.set(day, Number.isFinite(row.flow) ? row.flow : null);
  }
  sessions.set(end, latest.flow);
  const first = Math.min(...sessions.keys());
  const values = {'24h': latest.flow * 1_000_000};
  for (const days of [7, 15, 30]) {
    const start = end - (days - 1) * DAY_MS;
    const flows = [...sessions].filter(([day]) => day >= start).map(([, flow]) => flow);
    values[days + 'd'] = first <= start && flows.every(Number.isFinite)
      ? Math.round(flows.reduce((sum, flow) => sum + flow, 0) * 1_000_000)
      : null;
  }
  return {
    date,
    netUsd: values['24h'],
    sevenSessionNetUsd: Number.isFinite(latest.sum_7d) ? latest.sum_7d * 1_000_000 : null,
    values,
  };
}

export function createBitcoinEtfFlowService({fetcher = fetch, clock = Date.now} = {}) {
  let lastFlow = null;
  let pending;
  let result;
  let retryAt = 0;

  return function load() {
    if (pending) return pending;
    if (clock() < retryAt) return Promise.resolve(result);

    pending = (async () => {
      try {
        const response = await fetcher(SOURCE_URL, {signal: AbortSignal.timeout(15_000)});
        if (!response.ok) throw new Error('ETF flow source unavailable');
        lastFlow = parseBitcoinEtfFlow(await response.json());
        result = {flow: lastFlow, stale: false};
      } catch {
        result = {flow: lastFlow, stale: true};
      } finally {
        retryAt = clock() + (result.stale ? 60_000 : REFRESH_MS);
      }
      return result;
    })().finally(() => { pending = undefined; });
    return pending;
  };
}

export function bitcoinEtfFlowPlugin() {
  function attach(server) {
    const load = createBitcoinEtfFlowService();
    server.middlewares.use('/api/bitcoin-etf-flow', async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      if (req.method !== 'GET') {
        res.statusCode = 405;
        res.setHeader('Allow', 'GET');
        res.end(JSON.stringify({error: 'Method not allowed'}));
        return;
      }
      const result = await load();
      if (!result.flow) res.statusCode = 503;
      res.end(JSON.stringify(result));
    });
  }

  return {name:'bitcoin-etf-flow', configureServer:attach, configurePreviewServer:attach};
}
