import { useId, type ReactNode } from 'react';
import { CopyButton } from './CopyButton.js';

export function RequestExchange({
  request,
  at,
  summary,
  counts,
  folded,
  onToggle,
  children,
}: {
  request: string;
  at: string | null;
  summary?: string;
  counts: string;
  folded: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="request-exchange">
      <button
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
      {folded && summary && (
        <div className="exchange-actions">
          <CopyButton text={summary} label="Copy latest reply" />
        </div>
      )}
      <div id={id} hidden={folded} className="exchange-body">
        {!folded && children}
      </div>
    </section>
  );
}
