import test from 'node:test';
import assert from 'node:assert/strict';
import {createDailyMoversService,currentDailyMoverSymbols,selectDailyMovers} from '../daily-movers-server.mjs';
import {setDailyMoverSymbols,thresholdFor} from '../src/netflow/coinThresholds.js';
import {COINS} from '../src/netflow/netflow.js';
import {LiveMinuteFlow} from '../src/netflow/liveMinuteFlow.js';
import {NetflowAlarmGate} from '../src/netflow/netflowAlarm.js';
import {createLiveRestService} from '../spot-live-rest-server.mjs';

test('daily mover list selects ten liquid gainers and ten liquid losers, excluding majors and leveraged tokens',()=>{
 const tickers=[];
 for(let i=0;i<12;i++)tickers.push({symbol:`GAIN${i}USDT`,priceChangePercent:String(30-i),quoteVolume:'20000000'});
 for(let i=0;i<12;i++)tickers.push({symbol:`LOSS${i}USDT`,priceChangePercent:String(-30+i),quoteVolume:'20000000'});
 tickers.push({symbol:'BTCUSDT',priceChangePercent:'50',quoteVolume:'50000000'},{symbol:'UPTOKENUPUSDT',priceChangePercent:'90',quoteVolume:'50000000'},{symbol:'THINUSDT',priceChangePercent:'99',quoteVolume:'100000'});
 for (const symbol of ['DOGE','ADA','LINK','AVAX','SUI']) tickers.push({symbol:symbol+'USDT',priceChangePercent:'60',quoteVolume:'50000000'});
 const movers=selectDailyMovers(tickers,Date.UTC(2026,10,18));
 assert.equal(movers.length,20);assert.equal(movers.filter(x=>x.side==='GAINER').length,10);assert.equal(movers.filter(x=>x.side==='LOSER').length,10);
 assert.ok(movers.every(x=>x.quoteVolume>=10_000_000&&x.thresholdUSDT===2_000_000));assert.ok(movers.every(x=>!['BTC','ETH','BNB','SOL','XRP','USDC','DOGE','ADA','LINK','AVAX','SUI'].includes(x.symbol)));
});

test('daily movers use a fixed $2M threshold and live minute engine can subscribe to them',()=>{
 setDailyMoverSymbols(['GAIN0','LOSS0']);assert.equal(thresholdFor('GAIN0'),2_000_000);
 const now=Date.UTC(2026,10,18),engine=new LiveMinuteFlow(now-60_000,['GAIN0']);
 const first=engine.ingest({e:'aggTrade',s:'GAIN0USDT',a:1,T:now,p:'1',q:'1999999',m:false},now);
 const second=engine.ingest({e:'aggTrade',s:'GAIN0USDT',a:2,T:now,p:'1',q:'1',m:false},now);
 assert.equal(first.event,null);assert.equal(second.event?.thresholdUSDT,2_000_000);assert.equal(second.event?.side,'BUY');
 const gate=new NetflowAlarmGate();gate.arm(now);assert.equal(gate.accept(second.event,now),true);
 setDailyMoverSymbols([]);
});

test('REST fallback validates a daily mover with its $2M threshold',async()=>{
 setDailyMoverSymbols(['GAIN0']);const now=Date.UTC(2026,10,18);
 const service=createLiveRestService({clock:()=>now,fetcher:async url=>({ok:true,status:200,json:async()=>url.includes('/time')?{serverTime:now}:[{a:1,T:now,p:'1',q:'2000000',m:false}]})});
 const result=await service(['GAIN0']);assert.deepEqual(result.events.map(x=>x.symbol),['GAIN0']);assert.equal(result.events[0].thresholdUSDT,2_000_000);
 setDailyMoverSymbols([]);
});

test('a thin market keeps available daily pairs active and REST supports the full 31-symbol watchlist',async()=>{
 const moment=Date.UTC(2026,10,18);
 let clock=moment;
 const tickers=Array.from({length:20},(_,i)=>({
  symbol:`MOVER${i}USDT`,priceChangePercent:i<10?i+1:-i,quoteVolume:20_000_000,
 }));
 let response=tickers.slice(0,11);
 const daily=createDailyMoversService({clock:()=>clock,fetcher:async()=>Response.json(response)});
 const partial=await daily();
 assert.equal(partial.movers.length,11);
 assert.match(partial.error,/Fewer than 10/);
 assert.deepEqual(currentDailyMoverSymbols(),partial.movers.map(mover=>mover.symbol));

 clock+=60_000;
 response=tickers;
 const full=await daily();
 assert.equal(full.movers.length,20);
 assert.equal(full.error,undefined);
 const symbols=[...COINS,...currentDailyMoverSymbols()];
 const rest=createLiveRestService({clock:()=>clock,fetcher:async url=>Response.json(
  url.includes('/time')?{serverTime:clock}:[{a:1,T:clock,p:'1',q:'5000000',m:false}],
 )});
 const snapshot=await rest(symbols);
 assert.equal(snapshot.rows.length,31);
 assert.deepEqual(snapshot.rows.map(row=>row.symbol),symbols);
 assert.equal(snapshot.rows.at(-1).thresholdUSDT,2_000_000);
 setDailyMoverSymbols([]);
});
