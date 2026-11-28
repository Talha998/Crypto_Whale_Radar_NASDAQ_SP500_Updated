import test from 'node:test';
import assert from 'node:assert/strict';
import {CANDLE_MS, evaluateEntry, lastClosedAt} from '../src/netflow/entrySetup.js';
import {createEntryCandlesService,parseClosedCandles} from '../futures-entry-candles-server.mjs';

const baseTime = Date.UTC(2026,10,23,18,5,12);
const closeTime = lastClosedAt(baseTime);
const range = Array.from({length:6},(_,i)=>({
  high:100, low:98, close:99, closeTime:closeTime - (6-i)*CANDLE_MS,
  quoteVolume:1_000, takerBuyQuote:500,
}));
const breakout = {high:102, low:99, close:101, closeTime, quoteVolume:1_000, takerBuyQuote:650};
const breakdown = {...breakout, high:99, low:96, close:97, takerBuyQuote:350};
const book = {fetchedAt:baseTime, bands:[{band:0.005,bidComplete:true,askComplete:true,bidUSDT:600,askUSDT:400}]};
const longContext = {symbol:'BTC', crypto:true, book};
const shortContext = {...longContext, book:{...book,bands:[{...book.bands[0],bidUSDT:400,askUSDT:600}]}};

test('closed range break produces a stable pending level, with confirmation only on a later retest',()=>{
  const candles = [...range, breakout];
  const result = evaluateEntry({candles,context:longContext,now:baseTime});
  assert.equal(result.side,'LONG');
  assert.equal(result.status,'Retest pending');
  assert.equal(result.level,100);
  assert.equal(evaluateEntry({candles,context:shortContext,previous:result,now:baseTime}),result);

  const followAt = baseTime + CANDLE_MS;
  const followUp = {...breakout, low:99.95, close:100.2, closeTime:closeTime + CANDLE_MS};
  const follow = evaluateEntry({candles:[...candles,followUp],context:longContext,previous:result,now:followAt});
  assert.equal(follow.status,'Confirmed');
  assert.equal(follow.level,100);
  const invalid = evaluateEntry({
    candles:[...candles,followUp,{...followUp,low:99,close:99,closeTime:closeTime+2*CANDLE_MS}],
    context:longContext, previous:follow, now:baseTime+2*CANDLE_MS,
  });
  assert.equal(invalid.status,'WAIT');
});

test('SHORT uses the prior range low, and clear opposing coin news or stale inputs block the trade idea',()=>{
  const candles = [...range,breakdown];
  assert.deepEqual(
    (({side,level,status})=>({side,level,status}))(evaluateEntry({candles,context:shortContext,now:baseTime})),
    {side:'SHORT',level:98,status:'Retest pending'},
  );
  const news = {fetchedAt:baseTime,articles:[{
    publishedAt:baseTime-30_000, impact:{direction:'Potential bullish',coins:['BTC']},
  }]};
  assert.equal(evaluateEntry({candles,context:{...shortContext,news},now:baseTime}).status,'WAIT');
  assert.equal(evaluateEntry({candles,context:shortContext,now:baseTime+CANDLE_MS}).status,'WAIT');
  const stale = {...shortContext,book:{...shortContext.book,fetchedAt:baseTime-26_000}};
  assert.equal(evaluateEntry({candles,context:stale,now:baseTime}).status,'WAIT');
  const weak = [...range,{...breakdown,takerBuyQuote:495}];
  assert.equal(evaluateEntry({candles:weak,context:shortContext,now:baseTime}).status,'WAIT');
});

test('provider ignores the open candle and requests only matching active USDT perpetuals once per close',async()=>{
  const raw = candle => [candle.closeTime-CANDLE_MS+1, String(candle.close), String(candle.high),
    String(candle.low), String(candle.close), '1', candle.closeTime, String(candle.quoteVolume),
    1, '0.5', String(candle.takerBuyQuote), '0'];
  const payload = [...range,breakout,{...breakout,closeTime:closeTime+CANDLE_MS}].map(raw);
  assert.equal(parseClosedCandles(payload,baseTime).at(-1).closeTime, closeTime);
  let calls = 0;
  const load = createEntryCandlesService({clock:()=>baseTime,fetcher:async url=>{
    if (url.includes('/exchangeInfo')) return Response.json({symbols:[
      {symbol:'BTCUSDT',status:'TRADING',quoteAsset:'USDT',contractType:'PERPETUAL'},
      {symbol:'ETHUSDT',status:'TRADING',quoteAsset:'USDT',contractType:'CURRENT_QUARTER'},
    ]});
    calls++;
    assert.match(url,/symbol=BTCUSDT&interval=5m/);
    return Response.json(payload);
  }});
  const first = await load(['BTC','ETH']);
  assert.equal(first.rows[0].status,'ready');
  assert.equal(first.rows[1].status,'unsupported');
  assert.equal((await load(['BTC'])).rows[0],first.rows[0]);
  assert.equal(calls,1);
});
