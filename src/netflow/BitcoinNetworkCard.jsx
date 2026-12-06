import React, { useEffect, useState } from 'react';
import { thresholdFor } from './coinThresholds.js';
import { livePrice, pktDateTime } from './liveMinuteFlow.js';
import { usd } from './netflow.js';

const integers = new Intl.NumberFormat('en-US');
const signedCount = new Intl.NumberFormat('en-US', { signDisplay: 'exceptZero' });
const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 2, signDisplay: 'exceptZero' });

function Time({ at }) {
  if (!Number.isFinite(at)) return <span>Time unavailable</span>;
  return <time dateTime={new Date(at).toISOString()}>{pktDateTime(at)}</time>;
}

export default function BitcoinNetworkCard({ stream, healthy, tick }) {
  const [network, setNetwork] = useState({ status: 'loading', snapshot: null });

  useEffect(() => {
    const controller = new AbortController();
    async function refresh() {
      try {
        const response = await fetch('/api/bitcoin-network', {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
        });
        if (!response.ok) throw Error('Node feed unavailable');
        const result = await response.json();
        if (!controller.signal.aborted) setNetwork(result);
      } catch {
        if (!controller.signal.aborted) setNetwork(previous => ({
          ...previous, status: previous.snapshot ? 'stale' : 'unavailable',
        }));
      }
    }
    refresh();
    const timer = setInterval(refresh, 60_000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, []);

  const { snapshot } = network;
  const marketFresh = healthy && !stream?.stale && Number.isFinite(stream?.lastTrade) && tick - stream.lastTrade <= 15_000;
  const windowEnd = stream?.windowEnd ?? stream?.asOf;
  const flowReady = marketFresh && stream.ready && Number.isFinite(stream.net) &&
    Number.isFinite(windowEnd) && tick - windowEnd <= 15_000;
  const move = flowReady && Number.isFinite(stream.priceChangePct)
    ? Math.round(stream.priceChangePct * 100) / 100 : null;
  const pressure = flowReady ? stream.net : null;
  const limit = thresholdFor('BTC');
  const comparison = snapshot?.comparison;
  const nodeTotals = snapshot?.nodeTotals;
  const nodeDelta = comparison ? snapshot.count - comparison.count : null;

  return <section className="btc-network-card" aria-labelledby="btc-network-title">
    <header className="btc-network-heading">
      <div>
        <h3 id="btc-network-title"><span className="coin-icon coin-BTC" aria-hidden="true">₿</span> Bitcoin Network &amp; Market</h3>
        <p>Node count shows how many Bitcoin nodes the crawler could reach. Price movement and trade pressure come from Binance Spot.</p>
      </div>
      <span className="btc-network-clock">Dashboard time <Time at={tick} /></span>
    </header>
    <div className="btc-network-metrics">
      <div>
        <h4>Reachable Bitcoin nodes</h4>
        <strong>{snapshot ? integers.format(snapshot.count) : '—'}</strong>
        <small>{network.status === 'loading' ? 'Loading network snapshot…' : network.status === 'ready' ? 'Snapshot available' :
          snapshot ? 'Last known snapshot' : 'Node data unavailable'} · BTC Nodes (Bitnodes)</small>
        {snapshot && <small>Snapshot <Time at={snapshot.snapshotAt} /></small>}
      </div>
      <div>
        <h4>Node change · about 24h</h4>
        <strong>{comparison ? `${signedCount.format(nodeDelta)} nodes` : '—'}</strong>
        {comparison ? <>
          <small>{percent.format(nodeDelta / comparison.count)} vs {integers.format(comparison.count)} nodes</small>
          <small>Compared with <Time at={comparison.snapshotAt} /></small>
          {nodeTotals ? <small className="btc-node-totals">
            Node total · <span className="btc-up" aria-label={`${integers.format(nodeTotals.appeared)} newly reachable`}>↑ {integers.format(nodeTotals.appeared)}</span>
            {' · '}<span className="btc-down" aria-label={`${integers.format(nodeTotals.disappeared)} no longer reached`}>↓ {integers.format(nodeTotals.disappeared)}</span>
          </small> : <small>Node breakdown unavailable</small>}
        </> : <small>Waiting for a comparable snapshot</small>}
      </div>
      <div>
        <h4>BTC price · Binance Spot</h4>
        <strong>{livePrice(stream?.price)}{Number.isFinite(stream?.price) && <span> USDT</span>}</strong>
        <small>{marketFresh ? 'Latest trade' : Number.isFinite(stream?.price) ? 'Last known trade' : 'Price unavailable'}</small>
        {Number.isFinite(stream?.lastTrade) && <small><Time at={stream.lastTrade} /></small>}
      </div>
      <div>
        <h4>Observed price move · 60s</h4>
        <strong className={move > 0 ? 'btc-up' : move < 0 ? 'btc-down' : undefined}>
          {move === null ? '—' : `${move > 0 ? 'Up' : move < 0 ? 'Down' : 'Flat'} ${percent.format(move / 100)}`}
        </strong>
        <small>{move === null ? 'Waiting for a complete trade window' : 'First to last trade in the window'}</small>
        {move !== null && <small>Window end <Time at={windowEnd} /></small>}
      </div>
      <div>
        <h4>Net trade pressure · 60s</h4>
        <strong className={pressure > 0 ? 'btc-up' : pressure < 0 ? 'btc-down' : undefined}>{usd(pressure)}</strong>
        <small>{!flowReady ? 'Waiting for a complete trade window' :
          pressure > 0 ? 'More aggressive buying' : pressure < 0 ? 'More aggressive selling' : 'Balanced buying and selling'}</small>
        {flowReady && <small>Window end <Time at={windowEnd} /></small>}
        <small>{flowReady && Math.abs(pressure) >= limit ? 'Threshold reached' :
          flowReady ? 'Below alarm threshold' : 'Alarm threshold'} · ±{usd(limit, false)}</small>
      </div>
    </div>
    {comparison && nodeTotals && <p className="btc-network-note">↑ Reachable only in the latest snapshot. ↓ Reachable only in the older snapshot.</p>}
    <p className="btc-network-note">Price move describes the last minute. Node changes and trade pressure alone cannot tell where BTC will move next.</p>
  </section>;
}
