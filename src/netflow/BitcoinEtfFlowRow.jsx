import React, {useEffect, useState} from 'react';
import {WINDOWS, usd} from './netflow.js';

const sessionDate = new Intl.DateTimeFormat('en-US', {
  dateStyle: 'medium',
  timeZone: 'UTC',
});

export default function BitcoinEtfFlowRow() {
  const [state, setState] = useState(null);

  useEffect(() => {
    let stopped = false;
    let request;

    async function load() {
      if (request) return;
      request = new AbortController();
      const timeout = setTimeout(() => request.abort(), 20_000);
      try {
        const response = await fetch('/api/bitcoin-etf-flow', {signal: request.signal});
        if (!response.ok) throw new Error('ETF flow unavailable');
        const data = await response.json();
        if (!data.flow || !Number.isFinite(data.flow.netUsd)) throw new Error('Invalid ETF flow');
        if (!stopped) setState(data);
      } catch {
        if (!stopped) setState(previous => ({flow: previous?.flow ?? null, stale: true}));
      } finally {
        clearTimeout(timeout);
        request = null;
      }
    }

    load();
    const timer = setInterval(load, 5 * 60_000);
    return () => {
      stopped = true;
      clearInterval(timer);
      request?.abort();
    };
  }, []);

  const flow = state?.flow;
  const asOf = flow ? sessionDate.format(new Date(flow.date)) : '';
  const status = flow ? `US spot ETFs · ${asOf}` : state ? 'ETF flow unavailable' : 'Loading ETF flow…';

  return <tr className="netflow-etf-row">
    <th scope="row" title="CoinBoss · US spot Bitcoin ETF flows · daily reporting in USD">
      <span className="coin-icon coin-BTC" aria-hidden="true">₿</span>Bitcoin ETF Flow
      <span className="netflow-symbol-detail" role="status">
        {status}{flow && state.stale ? ' · Last known' : ''}
      </span>
    </th>
    <td>—</td>{/* Latest price */}
    <td>—</td>{/* Alarm threshold */}
    <td>—</td>{/* Live 1-minute flow */}
    <td>—</td>{/* Bid depth */}
    <td>—</td>{/* Ask depth */}
    <td>—</td>{/* Liquidity Magnet */}
    <td>—</td>{/* Estimated futures liquidations */}
    <td>—</td>{/* Liquidation providers */}
    <td>—</td>{/* Entry setup */}
    <td>—</td>{/* Depth received */}
    {WINDOWS.map(([key, label]) => {
      const value = flow?.values?.[key];
      const available = Number.isFinite(value);
      const tone = state?.stale ? 'flow-stale' : value > 0 ? 'flow-positive' : value < 0 ? 'flow-negative' : '';
      const period = key === '24h' ? 'Latest reported US trading session' : `${label} net flow through ${asOf} (calendar days)`;
      return <td key={key} className={available ? tone : undefined}
        title={available ? `${period} · CoinBoss · USD` : undefined}>
        {usd(value)}
        {available && key === '24h' && <small>DAILY ETF FLOW</small>}
      </td>;
    })}
    <td>—</td>{/* Market cap */}
  </tr>;
}
