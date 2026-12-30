import React from 'react';
import {usd} from './netflow.js';
import {pktDateTime} from './liveMinuteFlow.js';

const priceFormats = [2, 4, 8, 12].map(maximumFractionDigits =>
  new Intl.NumberFormat('en-US', {style: 'currency', currency: 'USD', maximumFractionDigits}));
function formatPrice(price) {
  const precision = price >= 100 ? 0 : price >= 1 ? 1 : price >= 0.01 ? 2 : 3;
  return priceFormats[precision].format(price);
}
const PROVIDERS = [
  ['cmc', 'CoinMarketCap'],
  ['gecko', 'CoinGecko model'],
  ['glass', 'CoinGlass whales'],
];
const STATUSES = {
  setup: 'API key required',
  access: 'API access denied',
  limited: 'Rate limited',
  unavailable: 'Data unavailable',
  unsupported: 'No model coverage',
  noPositions: 'No tracked levels',
};

function ProviderLevels({name, provider}) {
  const ready = provider.status === 'ready';
  const title = ready ? `Reference ${formatPrice(provider.mark)} · ${pktDateTime(provider.updatedAt)}` : undefined;
  return <div className="netflow-provider-levels" title={title}>
    <div className="netflow-provider-name">{provider.name ?? name}</div>
    {ready ? ['short', 'long'].map(side => {
      const level = provider.levels[side];
      return <div className="netflow-liquidation-line" key={side}>
        <span>{side === 'short' ? 'Shorts ↑' : 'Longs ↓'}</span>
        <span>{level ? `${formatPrice(level.price)} · ≈${usd(level.usd, false)}` : '—'}</span>
      </div>;
    }) : <div className="netflow-provider-status">{STATUSES[provider.status]}</div>}
  </div>;
}

function BandTotal({result}) {
  return <div className="netflow-liquidation-source-label"
    title={`±2% of ${formatPrice(result.mark)} · ${result.sources.map(({source}) => source).join(' + ')}`}>
    Band total · ↑ {usd(result.totals.short, false)} · ↓ {usd(result.totals.long, false)}
  </div>;
}

export function CoinGlassWhales({result}) {
  const glass = result?.providers?.glass;
  const rows = glass?.rows ?? [];
  return <div className="position-clusters-whales">
    <strong>CoinGlass whales</strong>
    <p>{glass?.status === 'ready'
      ? `${rows.length.toLocaleString('en-US')} tracked Hyperliquid ${rows.length === 1 ? 'position' : 'positions'}`
      : STATUSES[glass?.status] ?? (result ? 'Data unavailable' : 'Loading provider estimates…')}</p>
    {result?.status === 'ready' && <BandTotal result={result} />}
    {rows.length > 0 && <details>
      <summary>View tracked positions</summary>
      <div className="position-clusters-whale-scroll" tabIndex={0} aria-label="CoinGlass tracked whale positions">
        <table>
          <thead><tr>
            <th scope="col">Side</th>
            <th scope="col">Liquidation · USD</th>
            <th scope="col">Distance from mark</th>
            <th scope="col">Position value · USD</th>
          </tr></thead>
          <tbody>{rows.map((row, index) => <tr key={index}>
            <td className={`position-clusters-side ${row.side}`}>{row.side === 'long' ? 'Long ↓' : 'Short ↑'}</td>
            <td>{formatPrice(row.price)}</td>
            <td>{row.distancePct.toFixed(2)}%</td>
            <td>{usd(row.usd, false)}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </details>}
  </div>;
}

export function LiquidationComparisonCell({result, enabled}) {
  if (!enabled) return <td>—</td>;
  if (!result?.providers) {
    return <td className="netflow-liquidation netflow-liquidation-comparison flow-stale" title={result?.reason}>
      {result ? 'No provider estimate available' : 'Loading provider estimates…'}
    </td>;
  }

  return <td className="netflow-liquidation netflow-liquidation-comparison">
    {PROVIDERS.map(([key, name]) => <ProviderLevels key={key} name={name} provider={result.providers[key]} />)}
    {result.status === 'ready' && <BandTotal result={result} />}
  </td>;
}

export function LiquidationComparisonNote() {
  return <p className="netflow-note netflow-liquidation-sources">
    Each provider shows the strongest price level in each direction within ±2% of its own reference.
    CoinMarketCap prices use the midpoint of each Hyperliquid price band. The CoinGecko-backed Binance
    model estimates USD from open-interest changes and assumed leverage. The Binance fallback uses exchange data directly. CoinGlass shows tracked Hyperliquid
    whales when an eligible API key is configured. The combined band total counts Hyperliquid once.
    {' '}<a href="https://www.coingecko.com/en/charts/liquidation-heatmap" target="_blank" rel="noreferrer">CoinGecko</a>
    {' · '}<a href="https://coinmarketcap.com/charts/liquidation-map/" target="_blank" rel="noreferrer">CoinMarketCap</a>
    {' · '}<a href="https://developers.coindesk.com/documentation/data-api/futures" target="_blank" rel="noreferrer">CoinDesk</a>
  </p>;
}
