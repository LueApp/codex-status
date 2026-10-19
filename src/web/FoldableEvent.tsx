import { useId, useState, type ReactNode } from 'react';

export function useEventFolding() {
  const [state, setState] = useState({ folded: false, overrides: new Map<string, boolean>() });
  return {
    isFolded: (id: string) => state.overrides.get(id) ?? state.folded,
    toggle: (id: string) =>
      setState((current) => ({
        ...current,
        overrides: new Map(current.overrides).set(
          id,
          !(current.overrides.get(id) ?? current.folded),
        ),
      })),
    setAll: (folded: boolean) => setState({ folded, overrides: new Map() }),
  };
}

export function FoldingControls({
  setAll,
  disabled,
}: {
  setAll: (folded: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="folding-controls" role="group" aria-label="Message folding">
      <button type="button" disabled={disabled} onClick={() => setAll(true)}>
        Fold all
      </button>
      <button type="button" disabled={disabled} onClick={() => setAll(false)}>
        Expand all
      </button>
    </div>
  );
}

export function FoldableEvent({
  label,
  at,
  preview,
  folded,
  onToggle,
  className = '',
  children,
}: {
  label: string;
  at: string | null;
  preview: string;
  folded: boolean;
  onToggle: () => void;
  className?: string;
  children: ReactNode;
}) {
  const bodyId = useId();
  const compact = preview.replace(/\s+/g, ' ').trim();
  const excerpt = compact.length > 180 ? `${compact.slice(0, 180)}…` : compact;
  return (
    <article className={`timeline-event ${className}`}>
      <button
        type="button"
        className="event-toggle"
        aria-expanded={!folded}
        aria-controls={bodyId}
        aria-label={`${folded ? 'Expand' : 'Fold'} ${label}`}
        onClick={onToggle}
      >
        <span className="event-chevron" aria-hidden="true">
          ›
        </span>
        <span className="event-meta">
          <span>{label}</span>
          <time dateTime={at ?? undefined}>
            {at ? new Date(at).toLocaleString() : 'Time not recorded'}
          </time>
        </span>
        <span className="event-fold-label" aria-hidden="true">
          {folded ? 'Expand' : 'Fold'}
        </span>
        {folded && <span className="event-preview">{excerpt || 'No text content'}</span>}
      </button>
      <div id={bodyId} hidden={folded}>
        {!folded && children}
      </div>
    </article>
  );
}
