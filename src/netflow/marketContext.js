export const SHORT_WINDOW_MINUTES = 0.5;
export const SHORT_WINDOW_MS = SHORT_WINDOW_MINUTES * 60_000;
export const LIVE_WINDOW_MS = 60_000;
export const MARKET_CONTEXT_WINDOWS = [SHORT_WINDOW_MINUTES, 1, 5, 15, 60];

export function describeMarket({price, spot, futures, interest, liquidations, compareInterest = true, compareFutures = true}) {
  if (!compareFutures) {
    if (![price, spot].every(Number.isFinite)) return 'Waiting for spot trade data.';
    const direction = price > 0 ? 'rose' : price < 0 ? 'fell' : 'was flat';
    const flow = spot > 0 ? 'net buying' : spot < 0 ? 'net selling' : 'balanced taker flow';
    return `Spot price ${direction} with ${flow}.`;
  }
  if (![price, spot, futures].every(Number.isFinite)) {
    return 'Waiting for spot and perpetual trade data to compare this move.';
  }
  if (compareInterest && !Number.isFinite(interest)) {
    return 'Waiting for open-interest data to compare this move.';
  }
  if (Math.abs(price) < 0.05) {
    return 'Spot price changed less than 0.05% in this window. The flow figures show which side traded more aggressively.';
  }
  const up = price > 0;
  const direction = up ? 'rose' : 'fell';
  const pressure = up ? 'buying' : 'selling';
  const sign = up ? 1 : -1;
  const positioning = interest > 0 ? 'open interest increased' : interest < 0 ? 'open interest fell' : 'open interest was flat';
  const interestSummary = compareInterest ? ` Futures ${positioning}.` : '';
  const pressureEnding = compareInterest ? `, and futures ${positioning}.` : '.';
  if (compareInterest && interest < 0 && liquidations?.[up ? 'short' : 'long'] > liquidations?.[up ? 'long' : 'short']) {
    return `Spot price ${direction} while open interest fell. Reported ${up ? 'short' : 'long'} liquidations were larger than the other side. Forced closures may have contributed to the move.`;
  }
  if (spot * sign > 0 && futures * sign > 0) {
    return `Spot price ${direction} with net ${pressure} on both spot and perpetuals.${interestSummary}`;
  }
  if (futures * sign > 0 && spot * sign <= 0) {
    return `Spot price ${direction} alongside perpetual net ${pressure}. Spot trade flow did not confirm that pressure${pressureEnding}`;
  }
  if (spot * sign > 0) return `Spot price ${direction} with spot net ${pressure}. Perpetual trade flow did not confirm that pressure${pressureEnding}`;
  return `Spot price ${direction} while trade flow was mixed or moved against price.${interestSummary}`;
}
