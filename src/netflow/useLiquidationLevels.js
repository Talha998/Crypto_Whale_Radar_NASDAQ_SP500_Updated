import {useEffect, useState} from 'react';

export default function useLiquidationLevels(symbols) {
  const [state, setState] = useState(null);
  const query = new URLSearchParams([...new Set(symbols)].sort().map(symbol => ['symbol', symbol])).toString();

  useEffect(() => {
    if (!query) return;
    let stopped = false;
    let active;

    async function load() {
      if (active) return;
      active = new AbortController();
      const timeout = setTimeout(() => active.abort(), 20_000);
      try {
        const response = await fetch('/api/liquidation-levels?' + query, {signal: active.signal});
        if (!response.ok) throw new Error('Liquidation estimates unavailable');
        const {rows} = await response.json();
        if (!Array.isArray(rows)) throw new Error('Invalid liquidation response');
        if (!stopped) setState({query, rows: new Map(rows.map(row => [row.symbol, row]))});
      } catch {
        if (!stopped) setState({query, error: true});
      } finally {
        clearTimeout(timeout);
        active = null;
      }
    }

    load();
    const timer = setInterval(load, 60_000);
    return () => {
      stopped = true;
      clearInterval(timer);
      active?.abort();
    };
  }, [query]);

  return state?.query === query ? state : null;
}
