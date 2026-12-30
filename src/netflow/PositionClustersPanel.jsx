import React, {useEffect, useState} from 'react';
import {formatPakistanDateTime} from '../markets/pakistanTime.js';
import {CoinGlassWhales} from './LiquidationComparison.jsx';
import useLiquidationLevels from './useLiquidationLevels.js';
import './position-clusters.css';

const REFRESH_MS = 15_000;
const PAGE_SIZES = [10, 25, 50, 100];
const price = new Intl.NumberFormat('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2});
const compact = new Intl.NumberFormat('en-US', {notation: 'compact', maximumFractionDigits: 2});

const COMPARISON_ENDPOINT = '/api/liquidation-comparison?includeWhaleRows=1';
const DEFAULT_COINS = ['BTC', 'ETH'];
const COMBINED_COINS = 'btc-eth';
const smallPrice = new Intl.NumberFormat('en-US', {maximumSignificantDigits: 8});
function formatPrice(value) {
  return value >= 1 ? price.format(value) : smallPrice.format(value);
}

function useFuturesCoins() {
  const [catalog, setCatalog] = useState({coins: DEFAULT_COINS, status: 'loading'});
  useEffect(() => {
    const lifetime = new AbortController();
    let timer;
    async function refresh() {
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(12_000)]);
        const response = await fetch('/api/binance-futures-coins', {signal});
        if (!response.ok) throw new Error('Catalog unavailable');
        const body = await response.json();
        if (!Array.isArray(body.coins)) throw new Error('Invalid contract catalog');
        if (!lifetime.signal.aborted) setCatalog(body);
      } catch {
        if (!lifetime.signal.aborted) setCatalog(previous => ({...previous, status: 'fallback'}));
      }
      if (!lifetime.signal.aborted) timer = setTimeout(refresh, 60_000);
    }
    refresh();
    return () => {
      lifetime.abort();
      clearTimeout(timer);
    };
  }, []);
  return catalog;
}

function useNearbyLiquidations(coin) {
  const [snapshot, setSnapshot] = useState(null);
  useEffect(() => {
    const lifetime = new AbortController();
    const symbols = coin === COMBINED_COINS ? DEFAULT_COINS : [coin];
    const query = new URLSearchParams(symbols.map(symbol => ['symbol', symbol]));
    let timer;
    async function refresh() {
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(20_000)]);
        const response = await fetch('/api/position-clusters?' + query, {signal});
        if (response.headers.get('content-type')?.includes('text/html')) {
          throw new Error('Start the Node server with npm run preview or npm run dev.');
        }
        if (!response.ok) throw new Error('Binance Futures data unavailable.');
        const body = await response.json();
        if (!Array.isArray(body.coins)) throw new Error('Binance Futures data unavailable.');
        if (!lifetime.signal.aborted) setSnapshot({coin, ...body});
      } catch (error) {
        if (!lifetime.signal.aborted) setSnapshot({coin, error: error.name === 'TimeoutError'
          ? 'Binance Futures request timed out.' : error.message});
      }
      if (!lifetime.signal.aborted) timer = setTimeout(refresh, REFRESH_MS);
    }
    refresh();
    return () => {
      lifetime.abort();
      clearTimeout(timer);
    };
  }, [coin]);
  return snapshot?.coin === coin ? snapshot : null;
}

export function CompactLiquidationTotals({totals}) {
  if (!totals) return null;
  return <span className="netflow-coin-liquidations" aria-label="Binance Futures nearby liquidation totals">
    {['long', 'short'].map(side => {
      const {count, usd} = totals[side];
      return <span key={side} title={`Estimated total ${price.format(usd)} USDT`}>
        <strong className={`position-clusters-side ${side}`}>
          {side === 'long' ? 'Long' : 'Short'} · {count.toLocaleString('en-US')} {count === 1 ? 'row' : 'rows'}
        </strong>
        <span>Est. {usd > 0 ? '≈' : ''}{compact.format(usd)} USDT</span>
      </span>;
    })}
  </span>;
}

function ListTotals({summary}) {
  if (!summary) return <p>List totals unavailable</p>;
  const {totals, largest} = summary;
  return <dl className="position-clusters-list-totals" aria-label="Totals across all modeled list rows">
    {['long', 'short'].map(side => {
      const {count, usd} = totals[side];
      return <div key={side}>
        <dt className={`position-clusters-side ${side}`}>
          {side === 'long' ? 'Long' : 'Short'} · {count.toLocaleString('en-US')} {count === 1 ? 'row' : 'rows'}
        </dt>
        <dd title={`${price.format(usd)} USDT`}>Est. total {usd > 0 ? '≈' : ''}{compact.format(usd)} USDT</dd>
        <dd className="position-clusters-largest">
          <strong>Largest liquidation</strong>
          {largest[side] ? <LevelDescription row={largest[side]} /> : 'No available level'}
        </dd>
      </div>;
    })}
  </dl>;
}

function LevelDescription({row}) {
  return <>≈{compact.format(row.usd)} USDT at {formatPrice(row.price)} · {row.distancePct.toFixed(2)}% away</>;
}

function NearbyBias({summary}) {
  if (!summary?.nearest) return <p>List-only bias unavailable</p>;
  const {bias, nearest} = summary;
  const heading = bias === 'up' ? 'Upside lean ↑' : bias === 'down' ? 'Downside lean ↓' : 'Balanced';
  return <div className="position-clusters-bias">
    <strong>List-only bias · <span className={bias}>{heading}</span></strong>
    <p>Nearest level {nearest.side === 'long' ? '↓' : '↑'} · <LevelDescription row={nearest} /></p>
  </div>;
}

export default function PositionClustersPanel() {
  const [coin, setCoin] = useState('BTC');
  const [search, setSearch] = useState('');
  const catalog = useFuturesCoins();
  const snapshot = useNearbyLiquidations(coin);
  const [side, setSide] = useState('all');
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState('all');
  const comparison = useLiquidationLevels(coin === COMBINED_COINS ? DEFAULT_COINS : [coin], COMPARISON_ENDPOINT);
  const selected = snapshot?.coins ?? [];
  const term = search.trim().toUpperCase().replace(/[\s/_-]+/g, '');
  const matches = catalog.coins.filter(symbol => (symbol.toUpperCase() + 'USDT').includes(term));
  const rows = selected.flatMap(item => item.rows.filter(row => side === 'all' || row.side === side)
    .map(row => ({...row, coin: item.coin, modelTime: item.modelTime})))
    .sort((a, b) => a.distancePct - b.distancePct || b.usd - a.usd);
  const rowsPerPage = pageSize === 'all' ? rows.length || 1 : Number(pageSize);
  const pageCount = Math.ceil(rows.length / rowsPerPage);
  const page = Math.min(currentPage, pageCount || 1);
  const anyReady = selected.some(item => item.status === 'ready');

  return <section className="position-clusters" aria-labelledby="position-clusters-title">
    <div className="position-clusters-toolbar">
      <div>
        <h2 id="position-clusters-title">Binance Futures · Liquidation Levels</h2>
        <p>Binance USDT perpetuals · All available modeled levels · Nearest first</p>
      </div>
      <div className="position-clusters-filters">
        <label>Search coins <input type="search" value={search} placeholder="BTC, ETH, SOL"
          onChange={event => setSearch(event.target.value)} /></label>
        <label>Coin <select value={coin} onChange={event => {
          setCoin(event.target.value);
          setSearch('');
          setCurrentPage(1);
        }}>
          {(!term || coin === COMBINED_COINS) && <option value={COMBINED_COINS}>BTC &amp; ETH</option>}
          {coin !== COMBINED_COINS && !matches.includes(coin) && <option value={coin}>{coin}</option>}
          {matches.map(symbol => <option key={symbol} value={symbol}>{symbol}</option>)}
        </select></label>
        <label>Side <select value={side} onChange={event => {setSide(event.target.value); setCurrentPage(1);}}>
          <option value="all">Long &amp; Short</option><option value="long">Long</option><option value="short">Short</option>
        </select></label>
      </div>
    </div>
    {term && !matches.length && <p role="status">No contracts match this search.</p>}
    {catalog.status === 'fallback' && <p role="status">Contract list refresh unavailable. Showing previously available coins.</p>}
    <div className="position-clusters-market-summary">
      {selected.map(item => <div key={item.coin}>
        <strong>{item.coin}USDT</strong>
        <p>{item.mark == null ? 'Mark price unavailable' :
          `Mark ${formatPrice(item.mark)} USDT · ${formatPakistanDateTime(item.markTime)}`}</p>
        <ListTotals summary={item.summary} />
        <div className="position-clusters-insights">
          <NearbyBias summary={item.summary} />
          <CoinGlassWhales result={comparison?.rows.get(item.coin)} />
        </div>
      </div>)}
    </div>
    {rows.length > 0 ? <>
      <div className="position-clusters-scroll" tabIndex={0} aria-label="Binance Futures liquidation levels">
        <table>
          <thead><tr>
            <th scope="col">Coin</th>
            <th scope="col">Side</th>
            <th scope="col">Est. entry · USDT</th>
            <th scope="col">Est. liquidation · USDT</th>
            <th scope="col">Distance from mark</th>
            <th scope="col">Est. notional · USDT</th>
            <th scope="col">Model snapshot · PKT</th>
          </tr></thead>
          <tbody>{rows.slice((page - 1) * rowsPerPage, page * rowsPerPage).map(row => <tr key={row.coin + ':' + row.id}>
            <th scope="row">{row.coin}</th>
            <td><span className={`position-clusters-side ${row.side}`}>{row.side === 'long' ? 'Long ↓' : 'Short ↑'}</span></td>
            <td>{formatPrice(row.entry)}</td>
            <td><strong>{formatPrice(row.price)}</strong></td>
            <td>{row.distancePct.toFixed(2)}%</td>
            <td><strong title={price.format(row.usd)}>≈{compact.format(row.usd)}</strong></td>
            <td>{formatPakistanDateTime(row.modelTime)}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <div className="position-clusters-footer">
        <nav aria-label="Position pages">
          <label>Rows per page <select value={pageSize} onChange={event => {
            setPageSize(event.target.value);
            setCurrentPage(1);
          }}>
            <option value="all">All ({rows.length.toLocaleString('en-US')})</option>
            {PAGE_SIZES.map(size => <option key={size} value={size}>{size}</option>)}
          </select></label>
          {pageSize !== 'all' && <>
            <button type="button" disabled={page <= 1} onClick={() => setCurrentPage(page - 1)}>Previous</button>
            <span>Page {page} of {pageCount}</span>
            <button type="button" disabled={page >= pageCount} onClick={() => setCurrentPage(page + 1)}>Next</button>
          </>}
        </nav>
      </div>
    </> : <p className="position-clusters-status" role="status">{snapshot?.error ?? (anyReady
      ? 'No modeled liquidation levels for these filters.'
      : snapshot ? 'Binance Futures liquidation estimates are unavailable.' : 'Loading Binance Futures data…')}</p>}
    <p className="position-clusters-status">The list-only bias compares the largest single estimated level above and below the mark across all available levels. The price can move either way.</p>
    <p>Totals add the estimated notional of every Long and Short row for the coin across all pages. Binance keeps individual positions and account counts at each price level private.</p>
  </section>;
}
