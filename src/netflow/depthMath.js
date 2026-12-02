export const DEPTH_BAND = 0.02;
export const DEPTH_BAND_PERCENT = DEPTH_BAND * 100;

function measureBand(levels, side, boundary) {
 let totalUSDT = 0;
 let largestLevel = null;
 for (const {price, qty} of levels) {
  if (side === 'bid' ? price < boundary : price > boundary) break;
  const notionalUSDT = price * qty;
  totalUSDT += notionalUSDT;
  if (!largestLevel || notionalUSDT > largestLevel.notionalUSDT) {
   largestLevel = {side, price, notionalUSDT};
  }
 }
 return {totalUSDT, largestLevel};
}

export function summarizeDepth(book,limit=1000){
 function levels(raw,side){if(!Array.isArray(raw)||!raw.length)throw Error('Missing book side');return raw.map((v,i)=>{const price=Number(v[0]),qty=Number(v[1]);if(!Number.isFinite(price)||!Number.isFinite(qty)||price<=0||qty<=0)throw Error('Invalid book level');if(i&&!(side==='bid'?price<Number(raw[i-1][0]):price>Number(raw[i-1][0])))throw Error('Unsorted book');return {price,qty};});}
 const bids=levels(book.bids,'bid'),asks=levels(book.asks,'ask');
 if(bids[0].price>=asks[0].price)throw Error('Crossed order book');
 const mid=(bids[0].price+asks[0].price)/2,spreadPct=(asks[0].price-bids[0].price)/mid*100;
 const bidFloor=mid*(1-DEPTH_BAND),askCeiling=mid*(1+DEPTH_BAND);
 const bidComplete=bids.length<limit||bids.at(-1).price<=bidFloor,askComplete=asks.length<limit||asks.at(-1).price>=askCeiling;
 const bid = measureBand(bids, 'bid', bidFloor);
 const ask = measureBand(asks, 'ask', askCeiling);
 const liquidityMagnet = [bid.largestLevel, ask.largestLevel].filter(Boolean).sort((a, b) =>
  b.notionalUSDT - a.notionalUSDT || Math.abs(a.price - mid) - Math.abs(b.price - mid)
 )[0] ?? null;
 const bands=[{band:DEPTH_BAND,bidUSDT:bid.totalUSDT,askUSDT:ask.totalUSDT,bidComplete,askComplete,liquidityMagnet}];
 return {mid,spreadPct,bestBid:bids[0].price,bestAsk:asks[0].price,bidLevels:bids.length,askLevels:asks.length,lastUpdateId:book.lastUpdateId??null,bands};
}
