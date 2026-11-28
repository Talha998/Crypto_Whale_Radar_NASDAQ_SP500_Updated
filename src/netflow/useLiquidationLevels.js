import {useEffect, useState} from 'react';

const BATCH_SIZE = 20;

export default function useLiquidationLevels(symbols) {
  const [state, setState] = useState(null);
  const symbolKey = [...new Set(symbols)].join(',');

  useEffect(() => {
    if (!symbolKey) return;
    const requested = symbolKey.split(',');
    const lifetime = new AbortController();
    let timer;

    async function load() {
      for (let offset = 0; offset < requested.length; offset += BATCH_SIZE) {
        const batch = requested.slice(offset, offset + BATCH_SIZE);
        const query = new URLSearchParams(batch.map(symbol => ['symbol', symbol]));
        let rows = [];
        try {
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(20_000)]);
          const response = await fetch('/api/liquidation-levels?' + query, {signal});
          if (!response.ok) throw new Error('Liquidation estimates unavailable');
          const body = await response.json();
          if (!Array.isArray(body.rows)) throw new Error('Invalid liquidation response');
          rows = body.rows;
        } catch {
          rows = batch.map(symbol => ({symbol, status:'unavailable'}));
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
  }, [symbolKey]);

  return state?.key === symbolKey ? state : null;
}
