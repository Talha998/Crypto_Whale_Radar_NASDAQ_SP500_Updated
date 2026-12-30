import {useEffect, useState} from 'react';

const BATCH_SIZE = 20;

export default function useLiquidationLevels(symbols, endpoint = '/api/liquidation-levels', batchSize = BATCH_SIZE) {
  const [state, setState] = useState(null);
  const symbolKey = [...new Set(symbols)].join(',');

  useEffect(() => {
    if (!symbolKey) return;
    const requested = symbolKey.split(',');
    const lifetime = new AbortController();
    let timer;

    async function load() {
      for (let offset = 0; offset < requested.length; offset += batchSize) {
        const batch = requested.slice(offset, offset + batchSize);
        const query = new URLSearchParams(batch.map(symbol => ['symbol', symbol]));
        let rows = [];
        try {
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(20_000)]);
          const url = new URL(endpoint, window.location.origin);
          for (const [key, value] of query) url.searchParams.append(key, value);
          const response = await fetch(url, {signal});
          if (response.headers.get('content-type')?.includes('text/html')) {
            throw new Error('Open the app using npm run dev or npm run preview.');
          }
          if (!response.ok) throw new Error(`Local liquidation API returned HTTP ${response.status}.`);
          const body = await response.json();
          if (!Array.isArray(body.rows)) throw new Error('Local liquidation API returned an invalid response.');
          const received = new Map(body.rows.map(row => [row.symbol, row]));
          rows = batch.map(symbol => received.get(symbol) ??
            {symbol, status:'unavailable', reason:'Local liquidation API omitted this symbol.'});
        } catch (error) {
          const reason = error.name === 'TimeoutError' ? 'Local liquidation API timed out.'
            : error instanceof TypeError ? 'Could not reach the local liquidation API.' : error.message;
          rows = batch.map(symbol => ({symbol, status:'unavailable', reason}));
        }
        if (lifetime.signal.aborted) return;
        setState(previous => {
          const merged = new Map(previous?.key === symbolKey ? previous.rows : null);
          for (const row of rows) merged.set(row.symbol, row);
          return {key:symbolKey, rows:merged, loading:offset + batch.length < requested.length};
        });
      }
      timer = setTimeout(load, 60_000);
    }

    load();
    return () => {
      clearTimeout(timer);
      lifetime.abort();
    };
  }, [symbolKey, endpoint, batchSize]);

  return state?.key === symbolKey ? state : null;
}
