import React from 'react';
import NotificationBell from '../NotificationBell.jsx';
import {pktDateTime} from '../netflow/liveMinuteFlow.js';

export default function NewsNotificationBell({items, unread, onRead, onClear}) {
  return (
    <NotificationBell
      id="news-notifications"
      title="News notifications"
      buttonLabel={unread ? `News notifications, ${unread} unread` : undefined}
      count={unread}
      onOpen={onRead}
      action={<button type="button" onClick={onClear} disabled={!items.length}>Clear all</button>}
    >
      {() => items.length ? <ul className="news-bell-list">
          {items.map(article => {
            const bullish = article.impact.direction === 'Potential bullish';
            return <li key={article.id}>
              <strong className={bullish ? 'news-up' : 'news-down'}>{bullish ? 'Bullish' : 'Bearish'}</strong>
              <a href={article.url} target="_blank" rel="noopener noreferrer">{article.title}</a>
              <small>{article.publisher} · {pktDateTime(article.publishedAt ?? article.firstSeen)}</small>
            </li>;
          })}
        </ul> : <p>No new bullish or bearish news.</p>}
    </NotificationBell>
  );
}
