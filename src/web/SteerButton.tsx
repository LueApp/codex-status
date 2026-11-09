import { useState } from 'react';
import { useApiClient } from './ApiContext.js';
import { usePathPaste } from './use-path-paste.js';

export function SteerButton({
  control,
  open,
  onOpenChange,
}: {
  control: { id: string; available: boolean };
  open: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const { isAvailable } = useApiClient();
  return (
    <button
      aria-expanded={open}
      disabled={!control.available || (!open && !isAvailable())}
      onClick={() => onOpenChange?.(!open)}
    >
      {open ? 'Close live input' : 'Send live input'}
    </button>
  );
}

export function SteerForm({
  control,
  className,
  onClose,
  canPasteFilePaths = false,
}: {
  control: { id: string; available: boolean };
  className?: string;
  onClose: () => void;
  canPasteFilePaths?: boolean;
}) {
  const { api, isAvailable } = useApiClient();
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pathPaste = usePathPaste(canPasteFilePaths, busy || !control.available, setPrompt);
  async function send() {
    if (!isAvailable() || !control.available || !prompt.trim() || busy || pathPaste.reading) return;
    setBusy(true);
    setError('');
    try {
      await api(`/api/executions/${control.id}/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt }),
      });
      setPrompt('');
      onClose();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className={`live-input-form ${className ?? ''}`}>
      <textarea
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
        onKeyDown={(event) => {
          pathPaste.onKeyDown(event);
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault();
            void send();
          }
        }}
        onPaste={pathPaste.onPaste}
        maxLength={64000}
        rows={3}
        placeholder="Add direction to the current Codex turn"
        aria-label="Live input for current Codex turn"
      />
      {pathPaste.reading && (
        <span role="status" className="small-help">
          Reading copied file paths…
        </span>
      )}
      {pathPaste.error && (
        <span role="alert" className="warning">
          {pathPaste.error}
        </span>
      )}
      <button
        disabled={
          !isAvailable() || !prompt.trim() || busy || pathPaste.reading || !control.available
        }
        onClick={() => void send()}
      >
        {busy ? 'Sending…' : 'Send'}
      </button>
      {error && (
        <span className="warning" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
