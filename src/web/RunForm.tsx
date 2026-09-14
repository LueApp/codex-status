import { useEffect, useRef, useState } from 'react';
import { api, type AuthState } from './transport.js';
import type { ExecutionRecord } from '../shared/execution.js';
export interface ResumeTarget {
  sessionId?: string;
  title?: string;
}
export function RunForm({
  auth,
  target,
  onClose,
  onTask,
}: {
  auth: AuthState;
  target: ResumeTarget;
  onClose: () => void;
  onTask: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null),
    requestId = useRef(crypto.randomUUID());
  const [prompt, setPrompt] = useState(''),
    [cwd, setCwd] = useState(''),
    [title, setTitle] = useState(target.title ?? ''),
    [bypass, setBypass] = useState(false),
    [sandbox, setSandbox] = useState('workspace-write');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [record, setRecord] = useState<ExecutionRecord | null>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    if (!record || !['starting', 'running'].includes(record.status) || record.taskId) return;
    const timer = setInterval(() => {
      api<{ executions: ExecutionRecord[] }>('/api/executions')
        .then((r) => {
          const current = r.executions.find((e) => e.id === record.id);
          if (current) setRecord(current);
        })
        .catch(() => {});
    }, 1000);
    return () => clearInterval(timer);
  }, [record]);
  return (
    <dialog
      ref={dialog}
      className="task-dialog run-dialog"
      onCancel={onClose}
      aria-labelledby="run-title"
    >
      <div className="detail-shell">
        <header className="detail-header">
          <div className="detail-top">
            <span className="eyebrow">CONNECTED MACHINE · {auth.machine ?? 'CODEX'}</span>
            <button className="icon-button" aria-label="Close run form" onClick={onClose}>
              ✕
            </button>
          </div>
          <h2 id="run-title">
            {target.sessionId ? 'Continue this session' : 'Start a Codex task'}
          </h2>
          <p>Runs one prompt through codex exec on the connected machine.</p>
        </header>
        <div className="detail-body">
          <form
            className="run-form"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setError('');
              try {
                const result = await api<ExecutionRecord>('/api/executions', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    id: requestId.current,
                    mode: target.sessionId ? 'resume' : 'new',
                    sessionId: target.sessionId,
                    prompt,
                    cwd: cwd || undefined,
                    title: title || undefined,
                    bypass,
                    sandbox,
                  }),
                });
                setRecord(result);
              } catch (cause) {
                setError((cause as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {target.sessionId && (
              <p className="muted">
                Codex session <code>{target.sessionId}</code>
              </p>
            )}
            <label>
              Task title
              <input
                aria-label="Task title"
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  requestId.current = crypto.randomUUID();
                }}
                placeholder="A short, useful name"
                maxLength={500}
              />
            </label>
            <label>
              Project directory
              {target.sessionId && (
                <small>Optional; defaults to the saved session’s directory.</small>
              )}
              <input
                aria-label="Project directory"
                required={!target.sessionId}
                value={cwd}
                onChange={(e) => {
                  setCwd(e.target.value);
                  requestId.current = crypto.randomUUID();
                }}
                placeholder="/absolute/path/on/the/connected/machine"
              />
            </label>
            <label>
              Your prompt
              <textarea
                aria-label="Your prompt"
                required
                maxLength={64000}
                rows={7}
                value={prompt}
                onChange={(e) => {
                  setPrompt(e.target.value);
                  requestId.current = crypto.randomUUID();
                }}
                placeholder={
                  target.sessionId
                    ? 'What should Codex do next?'
                    : 'Describe the task and intended outcome.'
                }
              />
            </label>
            <label className="bypass-choice">
              <input
                type="checkbox"
                checked={bypass}
                onChange={(e) => {
                  setBypass(e.target.checked);
                  requestId.current = crypto.randomUUID();
                }}
              />
              Bypass approvals and sandbox
            </label>
            <small>This passes --dangerously-bypass-approvals-and-sandbox to Codex.</small>
            {!bypass && (
              <label>
                Sandbox
                <select
                  aria-label="Sandbox"
                  value={sandbox}
                  onChange={(e) => {
                    setSandbox(e.target.value);
                    requestId.current = crypto.randomUUID();
                  }}
                >
                  <option value="workspace-write">Allow changes inside the project</option>
                  <option value="read-only">Read only</option>
                </select>
              </label>
            )}
            {error && (
              <p className="warning" role="alert">
                {error}
              </p>
            )}
            {record ? (
              <div className="launch-result">
                <strong>
                  {record.status === 'failed'
                    ? 'Run could not start'
                    : record.status === 'unknown'
                      ? 'Run state needs inspection'
                      : 'Run accepted'}
                </strong>
                <p>
                  {record.status === 'failed'
                    ? 'Check Codex login and the project directory on this machine.'
                    : record.status === 'unknown'
                      ? 'The service restarted; inspect saved sessions before submitting this run again.'
                      : record.taskId
                        ? 'Open the task to follow progress and review the result.'
                        : 'Waiting for Codex to register its task…'}
                </p>
                {record.error && <pre className="output">{record.error}</pre>}
                {record.taskId && (
                  <button
                    type="button"
                    className="primary-button"
                    onClick={() => {
                      onClose();
                      onTask(record.taskId!);
                    }}
                  >
                    View task progress
                  </button>
                )}
              </div>
            ) : (
              <button className="primary-button" disabled={busy}>
                {busy ? 'Submitting…' : target.sessionId ? 'Resume session' : 'Run task'}
              </button>
            )}
          </form>
        </div>
      </div>
    </dialog>
  );
}
