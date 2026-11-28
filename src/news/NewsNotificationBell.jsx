import React, {useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {pktDateTime} from '../netflow/liveMinuteFlow.js';

export default function NewsNotificationBell({items, unread, onRead, onClear}) {
  const [open, setOpen] = useState(false);
  const widget = useRef(null);
  const button = useRef(null);

  useEffect(() => {
    if (!open) return;

    function closeOnOutsideClick(event) {
      if (!widget.current.contains(event.target)) setOpen(false);
    }

    function closeOnEscape(event) {
      if (event.key !== 'Escape') return;
      setOpen(false);
      button.current.focus();
    }

    document.addEventListener('pointerdown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);

  function toggle() {
    if (!open) onRead();
    setOpen(!open);
  }

  return createPortal(
    <aside className="news-bell-widget" ref={widget} aria-label="News alerts">
      <button type="button" className="news-bell-button" ref={button} onClick={toggle}
        aria-label={unread ? `News notifications, ${unread} unread` : 'News notifications'}
        aria-expanded={open} aria-controls="news-notifications">
        <span aria-hidden="true">🔔</span>
        {unread > 0 && <span className="news-bell-count" aria-hidden="true">{unread > 99 ? '99+' : unread}</span>}
      </button>
      <section id="news-notifications" className="news-bell-panel" aria-label="News notifications" hidden={!open}>
        <div className="news-bell-heading">
          <h2>News notifications</h2>
          <button type="button" onClick={onClear} disabled={!items.length}>Clear all</button>
        </div>
        {items.length ? <ul className="news-bell-list">
          {items.map(article => {
            const bullish = article.impact.direction === 'Potential bullish';
            return <li key={article.id}>
              <strong className={bullish ? 'news-up' : 'news-down'}>{bullish ? 'Bullish' : 'Bearish'}</strong>
              <a href={article.url} target="_blank" rel="noopener noreferrer">{article.title}</a>
              <small>{article.publisher} · {pktDateTime(article.publishedAt ?? article.firstSeen)}</small>
            </li>;
          })}
        </ul> : <p>No new bullish or bearish news.</p>}
      </section>
    </aside>,
    document.body,
  );
}
