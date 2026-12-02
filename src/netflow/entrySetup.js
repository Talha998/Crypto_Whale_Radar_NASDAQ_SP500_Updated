import {DEPTH_BAND,DEPTH_BAND_PERCENT} from './depthMath.js';

export const CANDLE_MS = 300_000;
export const ENTRY_BATCH_SIZE = 12;
const RETEST_TOLERANCE = 0.001;
const RANGE_CANDLES = 6;

export function lastClosedAt(now) {
  return Math.floor(now / CANDLE_MS) * CANDLE_MS - 1;
}

export function waitForEntry(reason, checkedAt) {
  return {status:'WAIT', reason, checkedAt};
}

function fresh(timestamp, now, maxAge) {
  return Number.isFinite(timestamp) && timestamp <= now + 2_000 && now - timestamp <= maxAge;
}

function headlineContext(news, symbol, now, crypto) {
  if (news?.stale || !fresh(news?.fetchedAt, now, CANDLE_MS)) {
    return {bias:0, note:'News feed unavailable or stale'};
  }

  const aliases = {XAU:'Gold', XAG:'Silver', SPY:'SPY / S&P 500'};
  const direct = [];
  const broad = [];
  for (const article of news.articles ?? []) {
    const impact = article.impact;
    const time = article.publishedAt ?? article.firstSeen;
    if (!fresh(time, now, 6 * 60 * 60_000)) continue;
    const direction = impact?.direction === 'Potential bullish' ? 1 :
      impact?.direction === 'Potential bearish' ? -1 : 0;
    if (!direction) continue;
    const mentions = article.title?.toUpperCase().match(/\$[A-Z0-9]+\b/g);
    if (impact.coins?.includes(aliases[symbol] ?? symbol) || mentions?.includes('$' + symbol)) {
      direct.push({direction, time});
    } else if (crypto && impact.coins?.includes('Broad crypto') &&
      ['Fed / Macro','Geopolitics','Tech / Nvidia','Regulation','ETF / Institutions'].includes(impact.category)) {
      broad.push({direction, time});
    }
  }
  const recent = (direct.length ? direct : broad).sort((a,b) => b.time - a.time).slice(0, 3);
  if (!recent.length) return {bias:0, note:'No recent directional headline for this market'};
  const bias = Math.sign(recent.reduce((sum, item) => sum + item.direction, 0));
  const direction = bias === 1 ? 'bullish' : bias === -1 ? 'bearish' : 'mixed';
  return {bias, direct:direct.length > 0, note:`${direct.length ? 'Coin-specific' : 'Market-wide'} headlines · ${direction}`};
}

function marketContext(context, level, now) {
  const {stream, book, liquidation, news, symbol, crypto} = context;
  const headlines = headlineContext(news, symbol, now, crypto);
  let flowBias = 0;
  let flow = 'Recent 1m netflow unavailable';
  const turnover = (stream?.buy ?? 0) + (stream?.sell ?? 0);
  if (stream?.ready && !stream.stale && fresh(stream.asOf ?? stream.lastTrade, now, 25_000) &&
      Number.isFinite(stream.net) && turnover > 0) {
    const imbalance = stream.net / turnover;
    if (Math.abs(imbalance) >= 0.10) flowBias = Math.sign(imbalance);
    flow = `Dashboard 1m flow · ${(imbalance * 100).toFixed(1)}% net / turnover`;
  }

  let depthBias = 0;
  let depth = 'Complete order-book band unavailable';
  const band = !book?.stale && fresh(book?.fetchedAt, now, 25_000)
    ? book.bands?.find(item => item.band === DEPTH_BAND) : null;
  if (band?.bidComplete && band.askComplete && band.bidUSDT + band.askUSDT > 0) {
    const imbalance = (band.bidUSDT - band.askUSDT) / (band.bidUSDT + band.askUSDT);
    if (Math.abs(imbalance) >= 0.10) depthBias = Math.sign(imbalance);
    depth = `Dashboard ±${DEPTH_BAND_PERCENT}% depth · ${(imbalance * 100).toFixed(1)}% bid/ask imbalance`;
  }
  const magnet = band?.liquidityMagnet;
  if (magnet && Math.abs(magnet.price / level - 1) <= 0.002) {
    depth += ` · ${magnet.side.toUpperCase()} magnet near setup`;
  }

  const levels = liquidation?.status === 'ready' && fresh(liquidation.updatedAt, now, 30 * 60_000)
    ? liquidation.levels : null;
  const nearby = levels ? Object.entries(levels).flatMap(([side, item]) =>
    item && Math.abs(item.price / level - 1) <= 0.002
      ? [`${side} cluster · ${item.price.toLocaleString('en-US', {maximumSignificantDigits:10})} USDT`] : []) : [];
  return {flowBias, depthBias, headlines, evidence:[
    flow, depth, headlines.note,
    nearby.length ? `Estimated liquidation near setup · ${nearby.join(' / ')}` :
      levels ? 'No estimated liquidation cluster within 0.2% of setup' : 'Estimated liquidation data unavailable',
  ]};
}

export function evaluateEntry({candles, context, previous, now}) {
  const latest = candles.at(-1);
  const checkedAt = latest?.closeTime;
  const recent = candles.slice(-(RANGE_CANDLES + 1));
  if (checkedAt !== lastClosedAt(now) || recent.length !== RANGE_CANDLES + 1 ||
      recent.some((candle, index) => index > 0 && candle.closeTime - recent[index - 1].closeTime !== CANDLE_MS)) {
    return waitForEntry('Fresh, consecutive 5m candles unavailable');
  }
  if (previous?.checkedAt === checkedAt) return previous;

  if (previous?.side && checkedAt - previous.checkedAt === CANDLE_MS) {
    const direction = previous.side === 'LONG' ? 1 : -1;
    const beyond = direction * (latest.close / previous.level - 1);
    if (beyond < -RETEST_TOLERANCE) return waitForEntry('Price closed through the setup level', checkedAt);
    const news = headlineContext(context.news, context.symbol, now, context.crypto);
    if (news.direct && news.bias === -direction) return waitForEntry('New coin-specific headlines oppose the setup', checkedAt);
    if (previous.status === 'Confirmed') {
      if (beyond <= 0) return waitForEntry('Confirmation lost on the latest close', checkedAt);
      return checkedAt - previous.confirmedAt < 2 * CANDLE_MS ? {...previous, checkedAt} :
        waitForEntry('Confirmation expired', checkedAt);
    }
    if (checkedAt - previous.startedAt > 6 * CANDLE_MS) return waitForEntry('Retest window expired', checkedAt);
    const touched = latest.low <= previous.level * (1 + RETEST_TOLERANCE) &&
      latest.high >= previous.level * (1 - RETEST_TOLERANCE);
    if (touched && beyond > 0) {
      return {...previous, status:'Confirmed', checkedAt, confirmedAt:checkedAt, detectedAt:now,
        reason:'The completed 5m candle retested the level and closed on the setup side.'};
    }
    return {...previous, checkedAt};
  }

  const range = recent.slice(0, -1);
  const resistance = Math.max(...range.map(candle => candle.high));
  const support = Math.min(...range.map(candle => candle.low));
  const direction = latest.close > resistance ? 1 : latest.close < support ? -1 : 0;
  if (!direction) return waitForEntry('No closed 5m breakout or breakdown', checkedAt);

  const level = direction === 1 ? resistance : support;
  const futuresImbalance = (2 * latest.takerBuyQuote - latest.quoteVolume) / latest.quoteVolume;
  if (!Number.isFinite(futuresImbalance) || direction * futuresImbalance < 0.10) {
    return waitForEntry('Futures taker flow did not support the range break', checkedAt);
  }
  const market = marketContext(context, level, now);
  const {flowBias, depthBias, headlines} = market;
  const score = direction * (flowBias + depthBias + (headlines.direct ? 2 : 1) * headlines.bias);
  if (score <= 0 || headlines.direct && headlines.bias === -direction) {
    return {...waitForEntry('News and dashboard data did not corroborate the break', checkedAt), evidence:market.evidence};
  }

  return {
    side:direction === 1 ? 'LONG' : 'SHORT', level, status:'Retest pending', startedAt:checkedAt, checkedAt,
    reason:direction === 1 ? 'A closed 5m candle broke the prior range high.' : 'A closed 5m candle broke the prior range low.',
    evidence:[`Futures 5m flow · ${(futuresImbalance * 100).toFixed(1)}% net / turnover`, ...market.evidence],
  };
}
