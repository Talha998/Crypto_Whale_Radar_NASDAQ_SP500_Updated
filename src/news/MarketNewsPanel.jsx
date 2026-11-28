import React,{useEffect,useRef,useState} from 'react';
import NewsNotificationBell from './NewsNotificationBell.jsx';
import {NEWS_CATEGORIES} from './newsImpact.js';
import {pktDateTime} from '../netflow/liveMinuteFlow.js';
import './news.css';
function datePKT(ms){return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Karachi',year:'numeric',month:'2-digit',day:'2-digit'}).format(ms);}
function todayPKT(){return datePKT(Date.now());}
export default function MarketNewsPanel({alarmEnabled=false,onNewsSignal,onFeed}){
 const [data,setData]=useState(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[category,setCategory]=useState('All'),[direction,setDirection]=useState('All'),[query,setQuery]=useState(''),[hours,setHours]=useState(72),[tick,setTick]=useState(Date.now()),[clearDate,setClearDate]=useState(todayPKT),[clearing,setClearing]=useState(false);
 useEffect(()=>{onFeed?.(data);},[data,onFeed]);
 const [notifications,setNotifications]=useState({items:[],unread:0});
 const pending=useRef(false),abort=useRef(),seenNews=useRef(new Set()),newsInitialized=useRef(false);
 async function load(){
  if(pending.current)return;
  pending.current=true;
  setBusy(true);
  const ctrl=new AbortController();
  abort.current=ctrl;
  const timeout=setTimeout(()=>ctrl.abort(),20000);
  try{
   const res=await fetch('/api/market-news',{signal:ctrl.signal});
   if(!res.ok)throw Error();
   const body=await res.json();
   if(!Array.isArray(body.articles))throw Error();
   const alerts=[];
   for(const article of body.articles){
    if(seenNews.current.has(article.id))continue;
    seenNews.current.add(article.id);
    if(newsInitialized.current&&['Potential bullish','Potential bearish'].includes(article.impact?.direction)){
     alerts.push(article);
     onNewsSignal?.(article);
    }
   }
   newsInitialized.current=true;
   if(alerts.length){
    setNotifications(previous=>({
     items:[...alerts,...previous.items].slice(0,100),
     unread:previous.unread+alerts.length,
    }));
   }
   setData(body);
   setError('');
  }catch{
   if(ctrl.signal.reason!=='unmounted')setError('News API unavailable. Existing headlines may be old. Retrying automatically.');
  }finally{
   clearTimeout(timeout);
   pending.current=false;
   setBusy(false);
  }
 }
 useEffect(()=>{load();const timer=setInterval(load,120000),age=setInterval(()=>setTick(Date.now()),30000);return()=>{clearInterval(timer);clearInterval(age);abort.current?.abort('unmounted');};},[]);
 async function clearNewsDate(){if(!clearDate||clearing)return;if(!window.confirm(`Permanently remove archived headlines published on ${clearDate} (PKT)?`))return;setClearing(true);try{const res=await fetch('/api/market-news',{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({date:clearDate})});if(!res.ok)throw Error();setData(prev=>prev?{...prev,articles:prev.articles.filter(a=>datePKT(a.publishedAt??a.firstSeen)!==clearDate)}:prev);load();}catch{setError('Could not clear archived news for this date.');}finally{setClearing(false);}}
 const stale=!!error||data?.stale||!data?.fetchedAt||tick-data.fetchedAt>300000;
 const articles=(data?.articles||[]).filter(a=>(a.publishedAt??a.firstSeen)>=tick-hours*3600000&&(category==='All'||a.impact?.category===category)&&(direction==='All'||a.impact?.direction===direction)&&`${a.title} ${a.publisher} ${a.impact?.coins?.join(' ')}`.toLowerCase().includes(query.toLowerCase()));
 const bearish=articles.filter(a=>a.impact?.direction==='Potential bearish').length,bullish=articles.filter(a=>a.impact?.direction==='Potential bullish').length;
 return <section className="news-panel" aria-label="Market news and possible crypto impact">
 <NewsNotificationBell
  items={notifications.items}
  unread={notifications.unread}
  onRead={()=>setNotifications(previous=>({...previous,unread:0}))}
  onClear={()=>setNotifications({items:[],unread:0})}
 />
 <div className="news-heading"><div><span className="netflow-eyebrow">MACRO · NVIDIA / TECH · CRYPTO · POLICY</span><h2>Market News &amp; Possible Crypto Impact</h2><p>Public-feed API · No key needed · Automatic 2-minute refresh <span className={`news-status ${stale?'stale':''}`}>{!data?'CONNECTING':stale?'STALE / CHECK SOURCES':'FEED UPDATED'}</span></p></div><div className="news-actions"><button onClick={load} disabled={busy}>{busy?'Checking feeds…':'Refresh news'}</button><label>Clear news for date (PKT)<input type="date" value={clearDate} onChange={e=>setClearDate(e.target.value)} /></label><button className="news-clear-button" onClick={clearNewsDate} disabled={!clearDate||clearing}>{clearing?'Clearing…':'Clear date'}</button></div></div>
 <div className="news-context"><b>Possible impact, not a price prediction</b><span>New headlines classified Potential bullish or Potential bearish trigger a direction-specific alarm when Signal laptop alarm is enabled. First load does not replay old news. Labels are headline rules; check the original report and live prices. Gold and silver are represented by GLD/SLV ETF proxies in market monitoring.</span></div>
 <div className="news-filters"><label>Category<select value={category} onChange={e=>setCategory(e.target.value)}><option>All</option>{NEWS_CATEGORIES.map(c=><option key={c}>{c}</option>)}</select></label><label>Possible impact<select value={direction} onChange={e=>setDirection(e.target.value)}>{['All','Potential bullish','Potential bearish','Mixed / review','Unclear'].map(d=><option key={d}>{d}</option>)}</select></label><label>History<select value={hours} onChange={e=>setHours(Number(e.target.value))}><option value={24}>24 hours</option><option value={72}>72 hours</option><option value={168}>7 days</option></select></label><label>Search<input value={query} onChange={e=>setQuery(e.target.value)} placeholder="Nvidia, Fed, BTC, ETF…" /></label></div>
 <div className="news-summary"><span>{articles.length} headlines</span><span className="news-up">{bullish} potential bullish</span><span className="news-down">{bearish} potential bearish</span><small>Headline counts are not independent evidence or a trading score.</small></div>
 {(error||data?.storageError)&&<p className="netflow-warning" role="status">{error||data.storageError}</p>}
 <details className="news-sources"><summary>Source health · {data?.sources?.filter(s=>s.status==='ok').length??0}/{data?.sources?.length??8} available · Checked {data?.fetchedAt?pktDateTime(data.fetchedAt):'Waiting'}</summary><div>{data?.sources?.map(s=><span key={s.id} className={s.status==='ok'?'news-up':'news-down'}>{s.name}: {s.status==='ok'?`${s.count} feed items`:'Unavailable — other feeds continue'}</span>)}</div></details>
 <div className="news-list">{!articles.length?<p>{data?'No matching headlines in this time range. Try another category or 7 days.':'Loading public news feeds…'}</p>:articles.slice(0,100).map(a=>{const directionClass=a.impact?.direction==='Potential bullish'?'news-up':a.impact?.direction==='Potential bearish'?'news-down':'',marker=a.impact?.direction==='Potential bullish'?'BULLISH':a.impact?.direction==='Potential bearish'?'BEARISH':a.impact?.direction==='Mixed / review'?'MIXED':'UNCLEAR';return <article key={a.id} className="news-item"><div className="news-item-top"><span>{a.impact?.category}</span><b className={directionClass}>{a.impact?.direction||'Unclear'}</b><small className={`news-impact-marker ${directionClass}`}>{marker} · {a.impact?.importance||'Watch'}</small></div><h3><a href={a.url} target="_blank" rel="noopener noreferrer">{a.title}</a></h3><div className="news-meta"><b>{a.publisher}{a.official?' · Official':''}{a.indexed?' · Indexed headline':''}</b><span>Published: {a.publishedAt?pktDateTime(a.publishedAt):'Publisher time unavailable'}</span><span>First seen here: {pktDateTime(a.firstSeen)}</span></div><p><b>Possible crypto impact:</b> {a.impact?.reason}</p><div className="news-item-bottom"><span>Affected scope: {a.impact?.coins?.join(', ')}</span><span>{a.impact?.direct?'Named crypto asset':'Indirect / broad-market context'}</span></div></article>})}</div>
 <p className="news-footnote">First seen is when this app collected the headline, not proof of the first channel to publish it. Feeds can be delayed or blocked and do not cover every event. Impact labels do not place paper or exchange trades. News alarms are separate from the fixed watchlist’s ±$5M rolling 60-second netflow alarm.</p>
 </section>;
}
