import React, {useEffect,useRef} from 'react';
import {pktDateTime} from './liveMinuteFlow.js';
import {formatPakistanDate, formatPakistanTime} from '../markets/pakistanTime.js';

const priceFormat = new Intl.NumberFormat('en-US',{maximumSignificantDigits:12});
const formatLevel = value => priceFormat.format(value);
const compactTimestamp = new Intl.DateTimeFormat('en-GB', {
  timeZone:'Asia/Karachi', dateStyle:'medium', timeStyle:'short', hour12:true,
});

function ConfirmationTime({value}) {
  return <time dateTime={new Date(value).toISOString()} title={pktDateTime(value)}>
    {compactTimestamp.format(value).replace(/\b[ap]m\b/i, period => period.toUpperCase())}
  </time>;
}

export function EntrySetupCell({symbol, setup, onDetails}) {
  const side = setup.side ?? 'WAIT';
  return <td className="netflow-entry-cell">
    <button type="button" className={`netflow-entry-button ${side.toLowerCase()}`}
      aria-label={`${symbol} entry setup · ${side} · ${setup.status}`}
      title={setup.reason} onClick={()=>onDetails(symbol)}>
      <strong>{side}{setup.side && ` · ${formatLevel(setup.level)}`}</strong>
      <small>
        {setup.status === 'Confirmed' && <ConfirmationTime value={setup.detectedAt} />}
        {setup.side ? setup.status : 'View reason'}
      </small>
    </button>
  </td>;
}

export function EntrySetupDetails({symbol,setup,onClose}) {
  const dialog = useRef(null);
  useEffect(()=>{dialog.current.showModal();},[]);
  return <dialog className="netflow-entry-dialog" ref={dialog} aria-labelledby="entry-setup-title" onClose={onClose}>
    <form method="dialog">
      <h3 id="entry-setup-title">{symbol} Entry Setup</h3>
      <button type="submit">Close</button>
    </form>
    <p>{setup.side ? <strong>{setup.side} · {formatLevel(setup.level)} USDT · {setup.status}</strong> : <strong>WAIT</strong>}</p>
    <p>{setup.reason}</p>
    {setup.evidence && <ul>{setup.evidence.map(item=><li key={item}>{item}</li>)}</ul>}
    {setup.status === 'Confirmed' && <p>Signal received {pktDateTime(setup.detectedAt)}.</p>}
    {Number.isFinite(setup.checkedAt) && <p>5m Futures candle closed {pktDateTime(setup.checkedAt)}.</p>}
    <p>Confirmation means the candle and retest rules passed. Displayed prices are setup levels and fills can differ.</p>
  </dialog>;
}

export function ConfirmedEntryLog({history, alarmEnabled, onClear}) {
  const {entries, storageError} = history;
  return <section className="netflow-saved-log netflow-confirmed-log" aria-labelledby="confirmed-entry-log-title">
    <div className="netflow-event-heading">
      <h3 id="confirmed-entry-log-title">Confirmed entry signals · Futures 5m</h3>
      <div className="netflow-log-actions">
        <span>{alarmEnabled ? 'Sound alarm armed' : 'Enable alarm above for sound'}</span>
        <button type="button" className="netflow-clear-button" aria-label="Clear confirmed entry signals"
          onClick={onClear} disabled={!entries.length && !storageError}>Clear</button>
      </div>
    </div>
    <p>Latest 200 confirmations saved in this browser. Timestamps show when the signal was received.</p>
    {storageError && <p role="status" className="netflow-warning">Confirmed signal history could not be saved in this browser.</p>}
    {entries.length === 0 ? <p role="status">Waiting for confirmed LONG or SHORT signals.</p> :
      <div className="netflow-scroll">
        <table aria-labelledby="confirmed-entry-log-title">
          <thead><tr><th>Date · PKT</th><th>Time · PKT</th><th>Coin</th><th>Direction</th><th>Setup level · USDT</th></tr></thead>
          <tbody>{entries.map(entry => <tr key={entry.id}>
            <td>{formatPakistanDate(entry.detectedAt)}</td>
            <td><time dateTime={new Date(entry.detectedAt).toISOString()}>{formatPakistanTime(entry.detectedAt)}</time></td>
            <td><b>{entry.symbol}</b></td>
            <td className={entry.side === 'LONG' ? 'flow-positive' : 'flow-negative'}>{entry.side}</td>
            <td>{formatLevel(entry.level)}</td>
          </tr>)}</tbody>
        </table>
      </div>}
  </section>;
}
