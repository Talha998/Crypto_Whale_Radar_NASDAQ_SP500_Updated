import {useEffect, useRef, useState} from 'react';
import {CANDLE_MS, ENTRY_BATCH_SIZE, evaluateEntry, lastClosedAt, waitForEntry} from './entrySetup.js';

const HISTORY_KEY = 'netflow-confirmed-entry-setups-v1';
const HISTORY_LIMIT = 200;

function loadConfirmationHistory() {
  try {
    const entries = JSON.parse(localStorage.getItem(HISTORY_KEY));
    return {
      entries: Array.isArray(entries) ? entries.filter(entry =>
        typeof entry?.id === 'string' && typeof entry.symbol === 'string' &&
        ['LONG', 'SHORT'].includes(entry.side) && Number.isFinite(entry.level) &&
        Number.isFinite(entry.detectedAt) && Number.isFinite(entry.confirmedAt)
      ).slice(0, HISTORY_LIMIT) : [],
      storageError: false,
    };
  } catch {
    return {entries: [], storageError: true};
  }
}

export default function useEntrySetups(symbols, getContext, tick, onConfirmed) {
  const symbolKey = [...new Set(symbols)].join(',');
  const candleKey = lastClosedAt(tick - 8_000);
  const context = useRef(getContext);
  const [setups, setSetups] = useState(() => new Map());
  const [history, setHistory] = useState(loadConfirmationHistory);
  const historyRef = useRef(history);
  const previousSetups = useRef(setups);
  const alert = useRef(onConfirmed);
  useEffect(() => { context.current = getContext; }, [getContext]);
  useEffect(() => { alert.current = onConfirmed; }, [onConfirmed]);

  useEffect(() => {
    function syncHistory(event) {
      if (event.storageArea !== localStorage || (event.key !== HISTORY_KEY && event.key !== null)) return;
      const nextHistory = loadConfirmationHistory();
      historyRef.current = nextHistory;
      setHistory(nextHistory);
    }
    window.addEventListener('storage', syncHistory);
    return () => window.removeEventListener('storage', syncHistory);
  }, []);

  function saveHistory(entries) {
    let storageError = false;
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(entries));
    } catch {
      storageError = true;
    }
    const nextHistory = {entries, storageError};
    historyRef.current = nextHistory;
    setHistory(nextHistory);
  }

  useEffect(() => {
    const previous = previousSetups.current;
    previousSetups.current = setups;
    const {entries} = historyRef.current;
    const added = [];
    for (const [symbol, setup] of setups) {
      if (setup.status !== 'Confirmed' || previous.get(symbol)?.confirmedAt === setup.confirmedAt) continue;
      const {side, level, confirmedAt, detectedAt} = setup;
      const id = `${symbol}:${side}:${confirmedAt}`;
      if (!entries.some(entry => entry.id === id)) {
        added.push({id, symbol, side, level, confirmedAt, detectedAt});
      }
    }
    if (!added.length) return;

    const nextEntries = [...added, ...entries]
      .sort((a, b) => b.detectedAt - a.detectedAt)
      .slice(0, HISTORY_LIMIT);
    saveHistory(nextEntries);
    for (const entry of added) alert.current?.(entry);
  }, [setups]);

  useEffect(() => {
    if (!symbolKey) return;
    const lifetime = new AbortController();
    const requested = symbolKey.split(',');
    let retry;

    async function load(symbolsToCheck) {
      const retrySymbols = [];
      for (let offset=0; offset<symbolsToCheck.length; offset+=ENTRY_BATCH_SIZE) {
        if (lifetime.signal.aborted) return;
        const batch = symbolsToCheck.slice(offset,offset+ENTRY_BATCH_SIZE);
        const query = new URLSearchParams(batch.map(symbol => ['symbol',symbol]));
        let rows = [];
        try {
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(25_000)]);
          const response = await fetch('/api/entry-candles?'+query,{signal});
          if (response.ok) {
            const data = await response.json();
            if (Array.isArray(data.rows)) rows = data.rows;
          }
        } catch {
          // Affected rows can retry without losing the rest of the page.
        }
        if (lifetime.signal.aborted) return;
        const now = Date.now();
        const bySymbol = new Map(rows.map(row => [row.symbol,row]));
        const evaluations = batch.map(symbol => {
          const row = bySymbol.get(symbol);
          if (row?.status === 'ready' && row.candles?.at(-1)?.closeTime === lastClosedAt(now)) {
            return {symbol, candles:row.candles, context:context.current(symbol)};
          }
          if (row?.status === 'unsupported') return {symbol, result:waitForEntry('No matching Binance USDT perpetual')};
          retrySymbols.push(symbol);
          return {symbol, retrying:true};
        });
        setSetups(previous => {
          const next = new Map(previous);
          for (const {symbol, result, candles, context, retrying} of evaluations) {
            const prior = previous.get(symbol);
            if (retrying) {
              next.set(symbol,{...prior,retrying:true});
              continue;
            }
            const setup = result ?? evaluateEntry({candles,context,previous:prior,now});
            next.set(symbol,{...setup,retrying:false});
          }
          return next;
        });
      }
      if (retrySymbols.length) retry = setTimeout(() => load(retrySymbols), 20_000);
    }

    load(requested);
    return () => {
      clearTimeout(retry);
      lifetime.abort();
    };
  }, [symbolKey,candleKey]);

  function entryFor(symbol) {
    const setup = setups.get(symbol);
    if (!setup) return waitForEntry('Checking 5m Futures candles…');
    if (setup.retrying) return waitForEntry('Fresh Futures candles unavailable · retrying');
    if (setup.checkedAt && candleKey - setup.checkedAt >= CANDLE_MS && tick - candleKey > 40_000) {
      return waitForEntry('Waiting for the latest closed 5m candle');
    }
    return setup;
  }

  return {entryFor, history, clearHistory: () => saveHistory([])};
}
