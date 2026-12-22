import { useEffect, useState } from 'react';
import type { DeliveryHold } from '../shared/delivery.js';
import { useApiClient } from './ApiContext.js';

export function DeliveryHolds({ heartbeat }: { heartbeat: string | null }) {
  const { api } = useApiClient();
  const [holds, setHolds] = useState<DeliveryHold[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [retryError, setRetryError] = useState(false);
  useEffect(() => {
    if (busy) return;
    const abort = new AbortController();
    api<{ holds: DeliveryHold[] }>('/api/delivery-holds', { signal: abort.signal })
      .then((result) => {
        if (!abort.signal.aborted) {
          setHolds(result.holds);
          setError(false);
        }
      })
      .catch(() => {
        if (!abort.signal.aborted) setError(true);
      });
    return () => abort.abort();
  }, [api, heartbeat, busy]);
  async function retry({ taskId, batchId }: DeliveryHold) {
    setRetryError(false);
    setBusy(true);
    try {
      await api('/api/delivery-holds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId, batchId }),
      });
    } catch {
      setRetryError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <p>
        Check the collector and server identities first. Retrying resends saved events without
        starting a run.
      </p>
      {retryError && (
        <p role="alert">Could not confirm the retry. Check the current hold before trying again.</p>
      )}
      {error && <p role="alert">Could not confirm delivery status. Check the local collector.</p>}
      {holds.map((hold) => (
        <p key={hold.batchId}>
          <code>{hold.taskId}</code> · Event {hold.seq} ·{' '}
          {hold.code === 'task-owner'
            ? 'Different collector'
            : hold.code === 'task-created'
              ? 'Task already exists'
              : 'Event identity conflict'}{' '}
          {hold.retrying ? (
            'Retry queued'
          ) : (
            <button disabled={busy} onClick={() => void retry(hold)}>
              Retry delivery
            </button>
          )}
        </p>
      ))}
    </>
  );
}
