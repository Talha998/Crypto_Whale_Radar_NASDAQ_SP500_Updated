import {useEffect,useState} from 'react';

import {SPOT_DETAILS_BATCH_SIZE,SPOT_PAGE_SIZES} from './spotCatalogLimits.js';
const EMPTY_ROWS=[];

function searchScore(symbol,query){
  const base=symbol.toUpperCase();
  const pair=base+'USDT';
  if(base===query||pair===query)return 0;
  if(base.startsWith(query))return 1;
  if(base.includes(query))return 2;
  return base!==query&&query.endsWith('USDT')&&pair.includes(query)?3:Infinity;
}

export default function useSpotCatalog(coreSymbols){
  const [catalog,setCatalog]=useState({symbols:[],loading:true,stale:false});
  const [query,setQuery]=useState('');
  const [page,setPage]=useState(1);
  const [pageSize,setPageSize]=useState(SPOT_PAGE_SIZES[0]);
  const [details,setDetails]=useState(null);

  useEffect(()=>{
    let stopped=false,controller;
    async function load(){
      if(controller)return;
      controller=new AbortController();
      const timeout=setTimeout(()=>controller.abort(),30000);
      try{
        const response=await fetch('/api/spot-catalog',{signal:controller.signal});
        if(!response.ok)throw Error('Catalog unavailable');
        const body=await response.json();
        if(!Array.isArray(body.symbols))throw Error('Invalid catalog');
        if(!stopped)setCatalog({...body,loading:false});
      }catch{
        if(!stopped)setCatalog(previous=>({...previous,loading:false,stale:true}));
      }finally{
        clearTimeout(timeout);
        controller=null;
      }
    }
    load();
    const timer=setInterval(load,60000);
    return()=>{stopped=true;clearInterval(timer);controller?.abort();};
  },[]);

  const symbols=[...new Set([...coreSymbols,...catalog.symbols])];
  const term=query.trim().toUpperCase().replace(/[\s/_-]+/g,'');
  const matches=term?symbols.map(symbol=>({symbol,rank:searchScore(symbol,term)}))
    .filter(item=>Number.isFinite(item.rank)).sort((a,b)=>a.rank-b.rank).map(item=>item.symbol):symbols;
  const lastPage=Math.max(1,Math.ceil(matches.length/pageSize));
  const currentPage=Math.min(page,lastPage);
  const offset=(currentPage-1)*pageSize;
  const visible=matches.slice(offset,offset+pageSize);
  const params=new URLSearchParams();
  for(const symbol of visible)if(!coreSymbols.includes(symbol))params.append('symbol',symbol);
  const requestKey=params.toString();

  useEffect(()=>{
    if(!requestKey)return;
    const symbols=new URLSearchParams(requestKey).getAll('symbol');
    const lifetime=new AbortController();
    let timer,failed=false;

    async function loadBatch(offset){
      if(offset===0)failed=false;
      const batch=symbols.slice(offset,offset+SPOT_DETAILS_BATCH_SIZE);
      const nextOffset=offset+batch.length;
      const hasMore=nextOffset<symbols.length;
      const params=new URLSearchParams(batch.map(symbol=>['symbol',symbol]));
      const startedAt=Date.now();
      let rows=EMPTY_ROWS;
      try{
        const signal=AbortSignal.any([lifetime.signal,AbortSignal.timeout(55_000)]);
        const response=await fetch('/api/spot-catalog-data?'+params,{signal});
        if(!response.ok)throw Error('Market data unavailable');
        const body=await response.json();
        if(!Array.isArray(body.rows))throw Error('Invalid market data');
        rows=body.rows;
      }catch{
        failed=true;
      }
      if(lifetime.signal.aborted)return;
      const batchFailed=failed;
      setDetails(previous=>{
        const current=previous?.key===requestKey?previous:null;
        const merged=new Map(current?.rows.map(row=>[row.symbol,row]));
        for(const row of rows)merged.set(row.symbol,row);
        return {
          key:requestKey,rows:[...merged.values()],
          loading:hasMore&&(current?.loading??true),
          error:hasMore?(current?.error??false):batchFailed,
        };
      });
      // Pace upstream requests and load the first rows before the whole page is ready.
      const delay=hasMore?Math.max(0,2_000-(Date.now()-startedAt)):10_000;
      timer=setTimeout(()=>loadBatch(hasMore?nextOffset:0),delay);
    }

    timer=setTimeout(()=>loadBatch(0),250);
    return()=>{clearTimeout(timer);lifetime.abort();};
  },[requestKey]);

  const current=details?.key===requestKey?details:null;
  return {
    query,changeQuery(value){setQuery(value);setPage(1);},
    page:currentPage,lastPage,setPage,visible,matchCount:matches.length,
    pageSize,changePageSize(value){setPageSize(value);setPage(1);},
    catalogLoading:catalog.loading,catalogStale:catalog.stale,
    rows:current?.rows??EMPTY_ROWS,detailsLoading:!!requestKey&&(!current||current.loading),detailsError:!!current?.error,
  };
}
