import React from 'react';
import NotificationBell from '../NotificationBell.jsx';
import {formatPakistanDateTime} from './pakistanTime.js';

export default function SignalNotificationBell({signals, formatNotional, onSelect}) {
  return (
    <NotificationBell
      id="signal-notifications"
      title="Signal notifications"
      side="left"
      count={signals.length}
      buttonLabel={`Signal notifications, ${signals.length} available`}
    >
      {close => signals.length ? (
        <ul className="news-bell-list">
          {signals.map(({key, market, event, time}) => (
            <li key={key}>
              <button type="button" className="signal-notification-item" onClick={() => {
                close();
                onSelect(key);
              }}>
                <span className="signal-notification-summary">
                  <strong>{event.symbol}</strong>
                  <span className={event.side === 'BUY' ? 'news-up' : 'news-down'}>
                    {event.side}
                  </span>
                  <strong>{formatNotional(event.notional)}</strong>
                </span>
                <small>{market === 'IEX' ? `${event.index} · Estimated IEX` : 'Binance Spot'}</small>
                <small>{formatPakistanDateTime(time)} · PKT</small>
              </button>
            </li>
          ))}
        </ul>
      ) : <p>No matching signals yet.</p>}
    </NotificationBell>
  );
}
