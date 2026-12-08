import React, {useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';

export default function NotificationBell({
  id, title, side = 'right', count, buttonLabel, onOpen, action, children,
}) {
  const [open, setOpen] = useState(false);
  const widget = useRef(null);
  const button = useRef(null);

  useEffect(() => {
    if (!open) return;

    function closeOnOutsideClick(event) {
      if (!widget.current?.contains(event.target)) setOpen(false);
    }

    function closeOnEscape(event) {
      if (event.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    }

    document.addEventListener('pointerdown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);

  function toggle() {
    if (!open) onOpen?.();
    setOpen(!open);
  }

  return createPortal(
    <aside className={`news-bell-widget news-bell-widget-${side}`} ref={widget} aria-label={title}>
      <button type="button" className="news-bell-button" ref={button} onClick={toggle}
        aria-label={buttonLabel || title}
        aria-expanded={open} aria-controls={id}>
        <span aria-hidden="true">🔔</span>
        {count > 0 && <span className="news-bell-count" aria-hidden="true">{count > 99 ? '99+' : count}</span>}
      </button>
      <section id={id} className="news-bell-panel" aria-label={title} hidden={!open}>
        <div className="news-bell-heading">
          <h2>{title}</h2>
          {action}
        </div>
        {open && children(() => setOpen(false))}
      </section>
    </aside>,
    document.body,
  );
}
