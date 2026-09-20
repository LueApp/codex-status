import { useState } from 'react';
import { api } from './api.js';

export function StopButton({ control }: { control: { id: string; stopping: boolean } }) {
  const [busy, setBusy] = useState(false);
  const [requested, setRequested] = useState(false);
  const [error, setError] = useState('');
  const stopping = control.stopping || requested;
  async function stop() {
    setBusy(true);
    setError('');
    try {
      await api(`/api/executions/${control.id}/stop`, { method: 'POST' });
      setRequested(true);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <span>
      <button
        disabled={busy || stopping}
        onClick={() => void stop()}
        title="Stop this Codex run. Changes already made are kept."
      >
        {stopping ? 'Stopping…' : busy ? 'Requesting stop…' : 'Stop'}
      </button>
      {error && (
        <span className="warning" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}
