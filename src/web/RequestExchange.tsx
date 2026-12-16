import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';

export function RequestExchange({
  request,
  at,
  summary,
  hasActivity,
  counts,
  folded,
  onToggle,
  actions,
  children,
}: {
  request: string;
  at: string | null;
  summary?: string;
  hasActivity: boolean;
  counts: string;
  folded: boolean;
  onToggle: () => void;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  const exchange = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const jumpAfterExpand = useRef(false);

  function jumpToBottom() {
    const activity = exchange.current?.querySelector<HTMLElement>('[data-last-activity]');
    activity?.scrollIntoView({ block: 'start', behavior: 'instant' });
    activity?.focus({ preventScroll: true });
  }

  function jumpToTop() {
    toggle.current?.scrollIntoView({ block: 'start', behavior: 'instant' });
    toggle.current?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    if (!folded && jumpAfterExpand.current) {
      jumpAfterExpand.current = false;
      jumpToBottom();
    }
  }, [folded]);

  return (
    <section ref={exchange} className="request-exchange">
      <button
        ref={toggle}
        type="button"
        className="exchange-toggle"
        aria-expanded={!folded}
        aria-controls={id}
        onClick={onToggle}
      >
        <span className="exchange-heading">
          <span>You · request</span>
          <span>
            {folded ? 'Expand exchange' : 'Fold exchange'}{' '}
            <span aria-hidden="true">{folded ? '▸' : '▾'}</span>
          </span>
        </span>
        <span className="exchange-prompt">
          {request || 'Request not available in loaded history'}
        </span>
        {folded && summary && (
          <span className="exchange-reply">
            <b>Codex</b> {summary.replace(/\s+/g, ' ').slice(0, 240)}
          </span>
        )}
        <span className="exchange-meta">
          <span>{counts}</span>
          {at && <time dateTime={at}>{new Date(at).toLocaleString()}</time>}
        </span>
      </button>
      {(!folded || hasActivity || actions) && (
        <div className="exchange-navigation" role="group" aria-label="Exchange navigation">
          {!folded && (
            <button type="button" onClick={jumpToTop} aria-label="Jump to top of exchange">
              <span aria-hidden="true">↑</span> Top
            </button>
          )}
          <button
            type="button"
            disabled={!hasActivity}
            aria-label="Jump to bottom of this exchange"
            title="Read the last Codex activity in this block"
            aria-controls={id}
            onClick={() => {
              if (folded) {
                jumpAfterExpand.current = true;
                onToggle();
              } else jumpToBottom();
            }}
          >
            <span aria-hidden="true">↓</span> Bottom
          </button>
          {!folded && (
            <button
              type="button"
              aria-label="Fold exchange"
              onClick={() => {
                jumpToTop();
                onToggle();
              }}
            >
              Fold
            </button>
          )}
          {actions}
        </div>
      )}
      <div id={id} hidden={folded} className="exchange-body">
        {!folded && children}
      </div>
    </section>
  );
}
