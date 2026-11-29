import { useState } from 'react';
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
  if (draft === null)
    return (
      <button disabled={disabled} onClick={() => setDraft(session.title)}>
        Rename
      </button>
    );
  return (
    <form
      className="session-rename"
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
          setDraft(null);
          onSaved(name);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : 'Could not save the session name.');
        } finally {
          setSaving(false);
        }
      }}
    >
      <input
        aria-label="Session name"
        autoFocus
        maxLength={500}
        value={draft}
        disabled={saving}
        onChange={(event) => setDraft(event.target.value)}
      />
      <button disabled={saving || !draft.trim()}>Save name</button>
      <button
        type="button"
        disabled={saving}
        onClick={() => {
          setDraft(null);
          setError('');
        }}
      >
        Cancel
      </button>
      {error && <span role="alert">{error}</span>}
    </form>
  );
}
