import { useEffect, useId, useRef, useState } from 'react';
import type {
  ExchangeChange,
  ExchangePreview,
  ExchangeRequest,
  ExchangeResult,
} from '../shared/exchange-actions.js';
import { useApiClient } from './ApiContext.js';
import type { ResumeTarget } from './RunForm.js';

export type OpenHistoryReply = (target: ResumeTarget) => void;

interface Props {
  collectorId: string;
  sessionId: string;
  turnId: string;
  onEdited: OpenHistoryReply;
}

// Keep the dialog outside the list. A live snapshot can remove the selected
// exchange before the HTTP response arrives, especially through the relay.
export function useExchangeEditor(
  collectorId: string,
  sessionId: string | null,
  onEdited?: OpenHistoryReply,
) {
  const { isAvailable } = useApiClient();
  const [selected, setSelected] = useState<{ sessionId: string; turnId: string }>();
  const button =
    onEdited && sessionId
      ? (turnId: string) => (
          <button
            type="button"
            aria-haspopup="dialog"
            disabled={!isAvailable()}
            onClick={() => setSelected({ sessionId, turnId })}
          >
            Revert / fork
          </button>
        )
      : undefined;
  const dialog = onEdited && selected && selected.sessionId === sessionId && (
    <ExchangeDialog
      collectorId={collectorId}
      sessionId={sessionId}
      turnId={selected.turnId}
      onEdited={onEdited}
      close={() => setSelected(undefined)}
    />
  );
  return { button, dialog };
}

function ExchangeDialog({
  collectorId,
  sessionId,
  turnId,
  onEdited,
  close,
}: Props & { close: () => void }) {
  const { api, isAvailable, machineName, connectionScope } = useApiClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const label = useId();
  const [preview, setPreview] = useState<ExchangePreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState<ExchangeChange>();
  const scope = connectionScope();
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    const abort = new AbortController();
    const input: ExchangeRequest = { collectorId, sessionId, turnId, action: 'preview' };
    void api<ExchangePreview>('/api/sessions/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]),
    })
      .then((value) => {
        if (!abort.signal.aborted) setPreview(value);
      })
      .catch((cause) => {
        if (!abort.signal.aborted) setError(cause.message);
      });
    return () => {
      abort.abort();
      element.close();
    };
  }, [api, collectorId, sessionId, turnId]);
  async function apply(action: ExchangeChange['action']) {
    if (!preview || busy || !isAvailable() || connectionScope() !== scope) return;
    const input: ExchangeChange = attempt ?? {
      id: crypto.randomUUID(),
      action,
      collectorId,
      sessionId,
      turnId,
      revision: preview.revision,
      stopExecution: action === 'revert' ? preview.stopExecution : undefined,
    };
    setAttempt(input);
    setError('');
    setBusy(true);
    try {
      const result = await api<ExchangeResult>('/api/sessions/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(40000),
      });
      if (!dialog.current?.open || connectionScope() !== scope) return;
      const restore = action !== 'fork';
      const note = [
        action === 'revert'
          ? 'Conversation reverted.'
          : 'Fork created. The original conversation is unchanged.',
        restore && preview.draft
          ? 'Review the restored draft before sending.'
          : 'No message has been sent.',
        restore && preview.shortened ? 'Some text was redacted or shortened.' : '',
        restore && preview.reattach ? 'Reattach any files you still need.' : '',
      ]
        .filter(Boolean)
        .join(' ');
      onEdited({ ...result, replyDraft: restore ? preview.draft : undefined, historyNote: note });
    } catch (cause) {
      setError(
        (cause as Error).message + ' Check the conversation before starting another change.',
      );
    } finally {
      setBusy(false);
    }
  }
  const disabled = busy || !isAvailable();
  const count = preview?.count ?? 0;
  return (
    <dialog
      ref={dialog}
      className="exchange-dialog"
      aria-labelledby={label}
      onCancel={(e) => {
        e.stopPropagation();
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <h3 id={label}>Revert or fork conversation</h3>
      <small>
        {machineName && machineName + ' · '}
        {sessionId}
      </small>
      {!preview && !error && <p role="status">Checking the saved conversation…</p>}
      {preview && (
        <>
          <blockquote>{preview.draft || 'No text in this request'}</blockquote>
          <p>Conversation changes leave files and external actions untouched.</p>
          {preview.liveInput && (
            <p className="warning">
              This exchange includes live input. The whole turn stays together.
            </p>
          )}
          <section>
            <h4>Fork into a new session</h4>
            <p>
              Keep the original. Start a separate conversation with the history before this request
              or through its answer.
            </p>
            <div>
              {preview.canForkBefore && (
                <button
                  type="button"
                  disabled={disabled || !!attempt}
                  onClick={() => void apply('forkBefore')}
                >
                  Fork before this exchange
                </button>
              )}
              {preview.canForkThrough && (
                <button
                  type="button"
                  disabled={disabled || !!attempt}
                  onClick={() => void apply('fork')}
                >
                  Fork through this exchange
                </button>
              )}
              {!preview.canForkBefore && !preview.canForkThrough && (
                <small>Finish a turn before forking.</small>
              )}
            </div>
          </section>
          <section>
            <h4>Revert in this session</h4>
            {preview.revertIssue ? (
              <p>{preview.revertIssue}</p>
            ) : (
              <>
                <p>
                  {preview.stopExecution && 'Stop the current run first. '}
                  {count === 1
                    ? 'Remove this request and its responses'
                    : `Remove this exchange and all ${count - 1} later turn${count === 2 ? '' : 's'}`}{' '}
                  from saved history and future context. This cannot be undone. The selected request
                  returns as an unsent draft.
                </p>
                <button
                  className="exchange-danger"
                  type="button"
                  disabled={disabled || !!attempt}
                  onClick={() => void apply('revert')}
                >
                  {preview.stopExecution ? 'Stop and revert' : 'Revert'}{' '}
                  {count === 1 ? 'exchange' : count + ' turns'}
                </button>
              </>
            )}
          </section>
        </>
      )}
      {busy && <p role="status">Waiting for Codex to confirm the change…</p>}
      {error && (
        <p role="alert" className="warning">
          {error}
        </p>
      )}
      <footer>
        {attempt && error && (
          <button type="button" disabled={disabled} onClick={() => void apply(attempt.action)}>
            Retry same request
          </button>
        )}
        <button type="button" disabled={busy} onClick={close}>
          {error ? 'Close' : 'Cancel'}
        </button>
      </footer>
    </dialog>
  );
}
