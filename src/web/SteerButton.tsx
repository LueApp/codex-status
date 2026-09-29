import { useState } from 'react';
import { api } from './api.js';

export function SteerButton({ control }: { control: { id: string; available: boolean } }) {
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function send() {
    if (!prompt.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await api(`/api/executions/${control.id}/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt }),
      });
      setPrompt('');
      setOpen(false);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <span className="live-input-control">
      <button disabled={!control.available || busy} onClick={() => setOpen((value) => !value)}>
        {open ? 'Close live input' : 'Send live input'}
      </button>
      {open && (
        <span className="live-input-form">
          <textarea
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault();
                void send();
              }
            }}
            maxLength={64000}
            rows={3}
            placeholder="Add direction to the current Codex turn"
            aria-label="Live input for current Codex turn"
          />
          <button
            disabled={!prompt.trim() || busy || !control.available}
            onClick={() => void send()}
          >
            {busy ? 'Sending…' : 'Send'}
          </button>
          {error && (
            <span className="warning" role="alert">
              {error}
            </span>
          )}
        </span>
      )}
    </span>
  );
}
