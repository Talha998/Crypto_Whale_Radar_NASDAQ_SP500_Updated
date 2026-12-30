const BAR_MS = 5 * 60_000;
const TIERS = [25, 50, 100];
const WEIGHT = 175;

function fresh(timestamp, now) {
  return Number.isFinite(timestamp) && timestamp > 0 &&
    timestamp >= now - 20 * 60_000 && timestamp <= now + BAR_MS;
}

export function coinGeckoModel(data, now, {includeSmallLevels = false} = {}) {
  const fields = ['times', 'high', 'low', 'close', 'oi_open', 'oi_close'];
  const length = data?.times?.length;
  if (!length || !fields.every(field => Array.isArray(data[field]) && data[field].length === length) ||
      data.stale || !fresh(data.data_to_ms, now)) return null;

  const bars = data.times.slice(-288).map((time, index) => {
    const i = length - Math.min(length, 288) + index;
    return {time, high: data.high[i], low: data.low[i], close: data.close[i],
      opened: [data.oi_close[i], data.oi_open[i]].every(value => Number.isFinite(value) && value >= 0)
        ? data.oi_close[i] - data.oi_open[i] : NaN};
  });
  if (bars.length < 12 || !bars.every((bar, index) =>
    Object.values(bar).every(Number.isFinite) && bar.low > 0 && bar.high >= bar.low &&
    bar.close >= bar.low && bar.close <= bar.high &&
    (!index || bar.time - bars[index - 1].time === BAR_MS))) return null;
  const last = bars.at(-1);
  if (!fresh(last.time, now)) return null;

  const closed = data.forming ? bars.slice(0, -1) : bars;
  const cutoffIndex = Math.ceil(closed.length * 0.8) - 1;
  const cutoff = includeSmallLevels ? 0 : Math.max(0, closed.map(bar => bar.opened).sort((a, b) => a - b)[cutoffIndex]);
  let levels = [];
  for (const bar of bars) {
    levels = levels.filter(level => level.side === 'long' ? bar.low > level.price : bar.high < level.price);
    if (bar.opened <= cutoff || (data.forming && bar === last)) continue;
    const entry = (bar.high + bar.low + bar.close) / 3;
    for (const leverage of TIERS) {
      const distance = 1 / leverage - 0.005;
      for (const [side, direction] of [['long', -1], ['short', 1]]) {
        const price = entry * (1 + direction * distance);
        levels.push({side, price, entry, usd: bar.opened * entry * leverage / WEIGHT});
      }
    }
  }
  return {source: 'CoinGecko model', mark: last.close, updatedAt: data.data_to_ms, levels};
}

export function coinMarketCapMap(data, symbol, id, now) {
  const updatedAt = Number(data?.asOf);
  if (data?.baseId !== id || data.coin?.symbol !== symbol || !fresh(updatedAt, now) ||
      !Number.isFinite(data.mark) || data.mark <= 0 ||
      !Array.isArray(data.longBuckets) || !Array.isArray(data.shortBuckets)) return null;

  const levels = [['long', data.longBuckets], ['short', data.shortBuckets]].flatMap(([side, buckets]) =>
    buckets.flatMap(bucket => {
      const {price, endPrice, amount} = bucket ?? {};
      if (![price, endPrice, amount].every(Number.isFinite) || price <= 0 || endPrice < price || amount <= 0) return [];
      return [{side, price: (price + endPrice) / 2, usd: amount}];
    })
  );
  if (!levels.length && (data.longBuckets.length || data.shortBuckets.length)) return null;
  return {source: 'CoinMarketCap', mark: data.mark, updatedAt, levels};
}

export function mergeLiquidationSources(gecko, cmc, glass) {
  const hyperliquid = cmc ?? glass;
  const reference = gecko ?? hyperliquid;
  if (!reference) return null;
  const mark = reference.mark;
  const low = mark * 0.98;
  const high = mark * 1.02;
  const sources = [gecko, hyperliquid].filter(source => source && source.mark >= low && source.mark <= high);
  const totals = {short: 0, long: 0};
  for (const source of sources) {
    for (const {side, price, usd} of source.levels) {
      if (side === 'long' ? price >= low && price < Math.min(mark, source.mark)
        : price <= high && price > Math.max(mark, source.mark)) totals[side] += usd;
    }
  }
  return {mark, totals, sources: sources.map(({source, updatedAt}) => ({source, updatedAt}))};
}

export function strongestLiquidationLevels(map) {
  const levels = {short: null, long: null};
  const amountsByPrice = {short: new Map(), long: new Map()};
  const {mark} = map;
  for (const {side, price, usd} of map.levels) {
    const inBand = side === 'long' ? price >= mark * 0.98 && price < mark
      : price > mark && price <= mark * 1.02;
    if (!inBand) continue;
    const amounts = amountsByPrice[side];
    const amount = (amounts.get(price) ?? 0) + usd;
    amounts.set(price, amount);
    const current = levels[side];
    if (!current || amount > current.usd ||
      (amount === current.usd && Math.abs(price - mark) < Math.abs(current.price - mark))) {
      levels[side] = {price, usd: amount};
    }
  }
  return {status: 'ready', mark, updatedAt: map.updatedAt, levels};
}

export function binanceLiquidationModel(candles, interest, symbol, now, options) {
  if (!Array.isArray(candles) || !Array.isArray(interest)) return null;
  const quantityAt = new Map();
  for (const point of interest) {
    if (point?.symbol !== symbol || !Number.isSafeInteger(point.timestamp) ||
      typeof point.sumOpenInterest !== 'string' || !point.sumOpenInterest.trim()) continue;
    const quantity = Number(point.sumOpenInterest);
    if (Number.isFinite(quantity) && quantity >= 0) quantityAt.set(point.timestamp, quantity);
  }

  const series = {times: [], high: [], low: [], close: [], oi_open: [], oi_close: []};
  // Match the start and end open-interest samples to each closed mark-price candle.
  for (const candle of candles) {
    if (!Array.isArray(candle)) continue;
    const [start, , high, low, close, , end] = candle;
    if (!Number.isSafeInteger(start) || end !== start + BAR_MS - 1 || end > now ||
      !quantityAt.has(start) || !quantityAt.has(end + 1)) continue;
    if (series.times.length && start !== series.times.at(-1) + BAR_MS) {
      for (const values of Object.values(series)) values.length = 0;
    }
    series.times.push(start);
    series.high.push(Number(high));
    series.low.push(Number(low));
    series.close.push(Number(close));
    series.oi_open.push(quantityAt.get(start));
    series.oi_close.push(quantityAt.get(end + 1));
  }

  const map = coinGeckoModel({...series, data_to_ms: series.times.at(-1) + BAR_MS}, now, options);
  return map ? {...map, source: 'Binance model (fallback)'} : null;
}
