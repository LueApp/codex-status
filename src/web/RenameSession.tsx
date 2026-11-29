import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useApiClient } from './ApiContext.js';
import type { SessionRow } from '../shared/sessions.js';

export function RenameSession({
  session,
  disabled,
  onSaved,
}: {
  disabled?: boolean;
  session: Pick<SessionRow, 'title' | 'id' | 'collectorId'>;
  onSaved: (name: string) => void;
}) {
  const { api } = useApiClient();
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const fieldId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const editing = draft !== null;
  useLayoutEffect(() => {
    if (!editing && !disabled && restoreFocus.current) {
      trigger.current?.focus({ preventScroll: true });
      restoreFocus.current = false;
    }
  }, [editing, disabled]);
  function closeEditor() {
    restoreFocus.current = true;
    setError('');
    setDraft(null);
  }
  if (draft === null)
    return (
      <button
        ref={trigger}
        type="button"
        className="rename-trigger"
        disabled={disabled}
        onClick={() => setDraft(session.title)}
      >
        <svg
          aria-hidden="true"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="m14.5 5.5 4 4M4 20l4.8-1.1L20 7.7a2.8 2.8 0 0 0-4-4L4.9 15.1 4 20Z" />
        </svg>
        Rename
      </button>
    );
  return (
    <form
      className="session-rename"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        if (!saving) closeEditor();
      }}
      onSubmit={async (event) => {
        event.preventDefault();
        if (saving || !draft.trim()) return;
        setSaving(true);
        setError('');
        try {
          const { name } = await api<{ name: string }>('/api/sessions/rename', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              collectorId: session.collectorId,
              sessionId: session.id,
              name: draft.trim(),
            }),
          });
          closeEditor();
          onSaved(name);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : 'Could not save the session name.');
        } finally {
          setSaving(false);
        }
      }}
    >
      <label htmlFor={fieldId}>Session name</label>
      <div className="rename-controls">
        <input
          id={fieldId}
          autoFocus
          maxLength={500}
          value={draft}
          disabled={saving}
          aria-describedby={error ? fieldId + '-error' : undefined}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setDraft(event.target.value)}
        />
        <div className="rename-actions">
          <button type="button" disabled={saving} onClick={closeEditor}>
            Cancel
          </button>
          <button className="rename-save" type="submit" disabled={saving || !draft.trim()}>
            {saving ? 'Saving…' : 'Save name'}
          </button>
        </div>
      </div>
      {error && (
        <span id={fieldId + '-error'} className="rename-error" role="alert">
          {error}
        </span>
      )}
    </form>
  );
}
