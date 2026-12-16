import { useExchangeEditor, type OpenHistoryReply } from './ExchangeButton.js';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { HistoryPage, SessionRow } from '../shared/sessions.js';
import { ConversationHistory } from './ConversationHistory.js';
import { useApiClient } from './ApiContext.js';
import { SessionInformation } from './SessionInformation.js';
import { ThreadIdentity } from './ThreadIdentity.js';

export function SessionHistory({
  session,
  enrollment,
  onClose,
  onTask,
  onResume,
  onEdited,
}: {
  session: SessionRow;
  enrollment?: ReactNode;
  onClose: () => void;
  onTask?: (id: string) => void;
  onEdited?: OpenHistoryReply;
  onResume?: () => void;
}) {
  const editor = useExchangeEditor(session.collectorId, session.id, onEdited);
  const titleId = useId();
  const { connectionLabel, machineName } = useApiClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState<HistoryPage | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  const command = `npm run collector -- resume ${session.id} --prompt-file follow-up.txt`;
  return (
    <dialog
      ref={dialog}
      className="task-dialog reading-dialog"
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      aria-labelledby={titleId}
      onClick={(e) => {
        if (e.target === dialog.current) onClose();
      }}
    >
      <div className="detail-shell">
        <header className="detail-header">
          <div className="detail-top">
            <span className="eyebrow">SAVED SESSION · {machineName ?? session.machine}</span>
            <button className="icon-button" onClick={onClose} aria-label="Close session">
              ✕
            </button>
          </div>
          <h2 id={titleId}>{session.title}</h2>
          {connectionLabel && <p className="connection-route">{connectionLabel}</p>}
          <span className="badge">
            {session.archived ? 'Archived' : 'Saved'} · {session.source}
          </span>
          {enrollment}
          <p>{session.project}</p>
          {session.subagent && (
            <p>
              Native subagent {session.subagent.path && <code>{session.subagent.path}</code>}. Send
              follow-ups through its parent conversation{' '}
              <code>{session.subagent.parentThreadId}</code>.
            </p>
          )}
        </header>
        <div className="detail-body">
          <section className="detail-summary">
            <ThreadIdentity
              threadId={session.id}
              machine={session.machine}
              collector={session.collectorId}
              cwd={session.cwd ?? session.modelSettings?.workingDirectory}
            />
            <SessionInformation
              session={{ ...session, machine: machineName ?? session.machine }}
              metrics={page?.metrics === undefined ? session.metrics : page.metrics}
            />
            <p>
              Saved history is a snapshot. It does not establish whether another Codex terminal is
              active.
            </p>
            {onTask && (
              <>
                <div className="session-actions">
                  {onResume && (
                    <button
                      onClick={() => {
                        onClose();
                        onResume();
                      }}
                    >
                      Resume from browser
                    </button>
                  )}
                  {session.monitoredTaskId && onTask && (
                    <button
                      onClick={() => {
                        onClose();
                        onTask(session.monitoredTaskId!);
                      }}
                    >
                      Open monitored task
                    </button>
                  )}
                  <button
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(command);
                        setCopied(true);
                      } catch {
                        setError('Clipboard unavailable. Copy the displayed command manually.');
                      }
                    }}
                  >
                    {copied ? 'Copied' : 'Copy resume command'}
                  </button>
                </div>
                <pre className="command">{command}</pre>
                <small>
                  Run on {machineName ?? session.machine} with a follow-up prompt file. Add Codex
                  flags after --, including --dangerously-bypass-approvals-and-sandbox when desired.
                </small>
              </>
            )}
          </section>
          {error && (
            <p className="warning" role="alert">
              {error}
            </p>
          )}
          <ConversationHistory
            key={`${session.collectorId}:${session.id}`}
            collectorId={session.collectorId}
            sessionId={session.id}
            onPage={setPage}
            exchangeButton={editor.button}
          />
        </div>
      </div>
      {editor.dialog}
    </dialog>
  );
}
