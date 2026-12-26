import React, {useEffect, useId, useRef, useState} from 'react';
import {livePrice, pktDateTime} from './liveMinuteFlow.js';
import {usd} from './netflow.js';
import {describeMarket, LIVE_WINDOW_MS, MARKET_CONTEXT_WINDOWS, SHORT_WINDOW_MINUTES} from './marketContext.js';
import './market-context.css';

const pct = (value, digits = 2) => Number.isFinite(value)
  ? `${value > 0 ? '+' : ''}${value.toFixed(digits)}%` : 'Unavailable';
const money = value => Number.isFinite(value) ? `${usd(value)} USDT`.replace('$', '') : 'Unavailable';
const timestamp = value => value ? pktDateTime(value) : '';
function windowLabel(minutes) {
  if (minutes === 'live') return 'Live';
  if (minutes === SHORT_WINDOW_MINUTES) return '30s';
  return minutes === 60 ? '1h' : `${minutes}m`;
}

function tradeMetric(value, format, market, asOf, isLive, currentData) {
  if (!isLive) return {value: format(value), coverage: '', asOf: Number.isFinite(value) ? asOf : undefined};
  if (currentData === undefined) return {value: 'Connecting…', coverage: ''};
  if (!market) return {value: 'Feed unavailable', coverage: ''};
  if (!Number.isFinite(value)) return {value: 'Waiting for trades…', coverage: ''};

  const seconds = Math.floor(market.observedMs / 1000);
  const coverage = market.observedMs < LIVE_WINDOW_MS ? ` · Partial window (${seconds}s covered)` : '';
  return {value: format(value), coverage, asOf};
}

function useContextData(symbol, interval, live = false) {
  const [data, setData] = useState();
  useEffect(() => {
    if (interval === null) {
      setData(undefined);
      return;
    }
    let active = true, controller;
    async function refresh() {
      if (controller) return;
      controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 18_000);
      try {
        const params = new URLSearchParams();
        if (symbol) params.set('symbol', symbol);
        if (live) params.set('window', 'live');
        const response = await fetch('/api/market-context?' + params, {signal: controller.signal});
        if (!response.ok) throw Error('Market context unavailable');
        const body = await response.json();
        if (active) setData(body);
      } catch {
        if (active) setData(null);
      } finally {
        clearTimeout(timeout);
        controller = null;
      }
    }
    refresh();
    const timer = setInterval(refresh, interval);
    return () => { active = false; clearInterval(timer); controller?.abort(); };
  }, [symbol, interval, live]);
  return data;
}

export function MarketBreadth() {
  const data = useContextData(null, 60_000);
  const breadth = data?.breadth;
  return <section className="market-breadth" aria-label="Top 50 Market Breadth">
    <strong>Top 50 Market Breadth</strong>
    <span>{breadth ? `15m · ${breadth.up} up · ${breadth.down} down · ${breadth.flat} flat · ${breadth.covered}/${breadth.target} covered`
      : data === undefined ? 'Loading…' : 'Unavailable'}</span>
    <small>Binance Spot USDT pairs ranked by 24h quote volume{breadth ? ` · ${timestamp(breadth.asOf)}` : ''}</small>
  </section>;
}

function Metric({label, value, source, asOf}) {
  return <div className="market-context-metric">
    <dt>{label}</dt>
    <dd>{value}</dd>
    <small>{source}{asOf ? ` · ${timestamp(asOf)}` : ''}</small>
  </div>;
}

function EstimateRow({levels, children}) {
  const upper = levels?.short?.usd;
  const lower = levels?.long?.usd;
  const canCompare = Number.isFinite(upper) && Number.isFinite(lower)
    && upper >= 0 && lower >= 0 && Math.max(upper, lower) >= 1_000_000;
  const bias = !canCompare ? null : upper > lower ? 'Bullish' : lower > upper ? 'Bearish' : 'Neutral';
  return <li>
    <div className="market-context-estimate-row">
      <span>{children}</span>
      {bias && <span className={'market-context-estimate-bias ' + bias.toLowerCase()}>{bias}</span>}
    </div>
  </li>;
}

function Estimate({comparison, model}) {
  const providers = Object.entries(comparison?.providers ?? {});
  const names = {cmc: 'CoinMarketCap', gecko: 'CoinGecko model', glass: 'CoinGlass whales'};
  const estimates = model?.levels && ['short', 'long'].map(side => {
    const level = model.levels[side];
    return level && `${side === 'short' ? 'Shorts ↑' : 'Longs ↓'} ${usd(level.price, false)} · ≈${usd(level.usd, false)}`;
  }).filter(Boolean);
  return <section>
    <h3>Estimated liquidation levels</h3>
    <ul>
      {estimates?.length > 0 && <EstimateRow levels={model.levels}><strong>CoinBoss</strong>{` · ${model.range === '7d' ? '7-day model' : '1-day model'} · ${estimates.join(' / ')}`}
        {model.status === 'stale' ? ' · Last available' : ''}{model.updatedAt ? ` · ${timestamp(model.updatedAt)}` : ''}</EstimateRow>}
      {providers.filter(([, provider]) => provider.status === 'ready').map(([key, provider]) => <EstimateRow key={key} levels={key === 'glass' ? undefined : provider.levels}>
        <strong>{provider.name ?? names[key]}</strong>{['short', 'long'].map(side => {
          const level = provider.levels?.[side];
          return level ? ` · ${side === 'short' ? 'Shorts ↑' : 'Longs ↓'} ${usd(level.price, false)} · ≈${usd(level.usd, false)}` : '';
        })}{provider.updatedAt ? ` · ${timestamp(provider.updatedAt)}` : ''}
      </EstimateRow>)}
      {!estimates?.length && !providers.some(([, provider]) => provider.status === 'ready') && <li>Estimated levels unavailable</li>}
      {comparison?.providers?.glass?.status !== 'ready' && <li>CoinGlass whales · {comparison?.providers?.glass?.status === 'setup' ? 'API key required' : 'Unavailable'}</li>}
    </ul>
  </section>;
}

export default function MarketContext({symbol, onClose, comparison, model, spotStream, spotPriceStale}) {
  const [minutes, setMinutes] = useState(15);
  const isShort = minutes === SHORT_WINDOW_MINUTES;
  const isLive = minutes === 'live';
  const hasInterestWindow = !isLive && minutes >= 5;
  const data = useContextData(symbol, isShort ? 5_000 : 20_000);
  const live = useContextData(symbol, isLive ? 1_000 : null, true);
  const dialog = useRef(null);
  const headingId = useId();
  useEffect(() => {
    const element = dialog.current;
    const trigger = document.activeElement;
    element.showModal();
    return () => {
      if (element.open) element.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);

  const tradeWindow = isLive ? live : data?.short;
  const usesTrades = isLive || isShort;
  const spot = usesTrades ? tradeWindow?.spot : data?.spot?.windows?.[minutes];
  const futures = usesTrades ? tradeWindow?.futures : data?.futures?.windows?.[minutes];
  const spotAsOf = usesTrades ? tradeWindow?.asOf : data?.spot?.asOf;
  const futuresAsOf = usesTrades ? tradeWindow?.asOf : data?.futures?.asOf;
  const interest = data?.interest?.windows?.[minutes];
  const accountRatio = data?.accountRatio;
  const volume24h = data?.volume24h;
  const feed = data?.liquidations;
  const liquidationWindow = isLive ? live?.liquidations : feed?.short;
  const amounts = usesTrades ? liquidationWindow?.amounts : feed?.windows?.[minutes];
  const liquidationAsOf = isLive ? live?.asOf : isShort ? feed?.short?.asOf : feed?.asOf;
  const observedMs = usesTrades ? liquidationWindow?.observedMs : feed?.observedMs;
  const windowMs = isLive ? LIVE_WINDOW_MS : minutes * 60_000;
  const covered = observedMs >= windowMs;
  const currentData = isLive ? live : data;
  const futuresUnavailable = (live?.futuresStatus ?? data?.futuresStatus) === 'unsupported';
  const futuresUnavailableLabel = 'No Binance USDT perpetual';
  const liquidations = amounts ? `Longs ${money(amounts.long)} · Shorts ${money(amounts.short)}`
    : currentData === undefined ? 'Connecting…' : 'Unavailable';
  const alignedInterest = Math.abs(spotAsOf - data?.interest?.asOf) <= 5 * 60_000;
  const summary = describeMarket({
    price: spot?.pricePct, spot: spot?.net, futures: spotAsOf === futuresAsOf ? futures?.net : null,
    compareInterest: hasInterestWindow, compareFutures: !futuresUnavailable,
    interest: alignedInterest ? interest : null,
    liquidations: covered && liquidationAsOf === spotAsOf ? amounts : null,
  });
  const warmingUp = isShort && [spot, futures].some(market => market
    && market.observedMs < windowMs && market.net === null);
  const comparingPartialLive = isLive && [spot?.net, futures?.net].every(Number.isFinite)
    && Math.min(spot.observedMs, futures.observedMs) < LIVE_WINDOW_MS;
  const reading = currentData === undefined ? 'Loading market context…'
    : warmingUp ? `Collecting ${windowMs / 1000} seconds of live trades…`
    : comparingPartialLive ? 'Showing trades received so far. The comparison starts once both feeds have 60 seconds of coverage.'
    : summary;
  const priceSource = usesTrades ? 'Binance Spot · rolling trades' : 'Binance Spot · completed minute candles';
  const flowSource = usesTrades ? ' · rolling trades' : '';
  const hasSpotPrice = Number.isFinite(spotStream?.price);
  const priceMetric = tradeMetric(spot?.pricePct, pct, spot, spotAsOf, isLive, currentData);
  const spotMetric = tradeMetric(spot?.net, money, spot, spotAsOf, isLive, currentData);
  const futuresMetric = tradeMetric(futures?.net, money, futures, futuresAsOf, isLive, currentData);

  return <dialog ref={dialog} className="market-context-dialog" aria-labelledby={headingId}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <header>
      <h2 id={headingId}>{symbol} Market Context</h2>
      <button type="button" onClick={onClose} autoFocus>Close</button>
    </header>
    <div className="market-context-controls">
      <div className="market-context-spot-price">
        <span>{symbol}/USDT · {hasSpotPrice && spotPriceStale ? 'Last spot price' : 'Live spot price'}</span>
        <strong>{hasSpotPrice ? livePrice(spotStream.price) : 'Waiting for price…'}</strong>
        {hasSpotPrice && spotStream.lastTrade && <small>{timestamp(spotStream.lastTrade)}</small>}
      </div>
      <div className="market-context-windows" role="group" aria-label="Market context time window">
        {['live', ...MARKET_CONTEXT_WINDOWS].map(option => <button key={option} type="button" aria-pressed={option === minutes}
          onClick={() => setMinutes(option)}>{windowLabel(option)}</button>)}
      </div>
    </div>
    <p className="market-context-reading" role="status">{reading}</p>
    <dl>
      <Metric label="Volume (24h)"
        value={volume24h ? `${usd(volume24h.quoteVolume, false).slice(1)} USDT`
          : data === undefined ? 'Loading…' : 'Unavailable'}
        source="Binance Spot · rolling 24h traded value" asOf={volume24h?.asOf} />
      <Metric label="Spot price change" value={priceMetric.value}
        source={priceSource + priceMetric.coverage} asOf={priceMetric.asOf} />
      <Metric label="Spot net taker flow" value={spotMetric.value}
        source={'Binance Spot' + flowSource + spotMetric.coverage} asOf={spotMetric.asOf} />
      <Metric label="Perpetual net taker flow" value={futuresUnavailable ? futuresUnavailableLabel : futuresMetric.value}
        source={'Binance USDⓈ-M Futures' + flowSource + futuresMetric.coverage} asOf={futuresMetric.asOf} />
      <Metric label="Open interest change" value={futuresUnavailable ? futuresUnavailableLabel : hasInterestWindow ? pct(interest) : 'Available from 5m'}
        source="Binance USDⓈ-M Futures · 5m snapshots" asOf={hasInterestWindow ? data?.interest?.asOf : undefined} />
      <Metric label="Long/Short Account Ratio"
        value={futuresUnavailable ? futuresUnavailableLabel : accountRatio ? `Long ${accountRatio.longPct.toFixed(2)}% · Short ${accountRatio.shortPct.toFixed(2)}%`
          : data === undefined ? 'Loading…' : 'Unavailable'}
        source="Binance USDⓈ-M Futures · latest 5m account snapshot" asOf={accountRatio?.asOf} />
      <Metric label="Latest funding rate" value={futuresUnavailable ? futuresUnavailableLabel : pct(data?.funding?.ratePct, 4)}
        source={`Binance USDⓈ-M Futures${data?.funding?.ratePct > 0 ? ' · Longs pay shorts' : data?.funding?.ratePct < 0 ? ' · Shorts pay longs' : ''}`}
        asOf={data?.funding?.asOf} />
      <Metric label="Reported liquidations" value={futuresUnavailable ? futuresUnavailableLabel : liquidations} source={`Binance USDⓈ-M Futures · public snapshots${amounts && !covered
        ? ` · Partial window (${Math.floor(observedMs / 1000)}s covered)` : ''}`} asOf={liquidationAsOf} />
    </dl>
    <p className="market-context-note">{isLive
      ? 'Price change, net taker flow and reported liquidations use a rolling 60-second window that includes the current second. The view refreshes every second.'
      : isShort ? 'Net taker flow is executed buying minus selling over the last 30 completed seconds. Reported liquidations cover the same window.'
      : 'Net taker flow is executed buying minus selling across completed minute candles. Reported liquidations use completed minutes.'}
      {' '}Exchange sampling may omit some liquidation events.</p>
    <Estimate comparison={comparison} model={model} />
  </dialog>;
}
