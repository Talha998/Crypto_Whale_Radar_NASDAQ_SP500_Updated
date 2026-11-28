import {COINS} from './netflow.js';

export const DAILY_MOVERS_PER_SIDE = 10;
export const COIN_RULES=Object.fromEntries(COINS.map(symbol=>[symbol,{threshold:5_000_000,group:'fixed'}]));
export const COIN_GROUPS=[{id:'fixed',name:COINS.join(' · ')+' · fixed ±$5M / minute',coins:COINS}];
const dailyMoverSet=new Set();
export function setDailyMoverSymbols(symbols=[]){dailyMoverSet.clear();symbols.forEach(symbol=>{if(/^[A-Z0-9]{2,15}$/.test(symbol))dailyMoverSet.add(symbol);});}
export const isDailyMover=symbol=>dailyMoverSet.has(symbol);
export const thresholdFor=symbol=>COIN_RULES[symbol]?.threshold??(isDailyMover(symbol)?2_000_000:Infinity);
