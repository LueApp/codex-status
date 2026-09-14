import { useEffect, useRef, useState } from 'react';
import { api, type AuthState } from './transport.js';
import type { ExecutionRecord } from '../shared/execution.js';
import { ModelControls } from './ModelControls.js';
export interface ResumeTarget {
  sessionId?: string;
  title?: string;
  model?: string;
  reasoningEffort?: string;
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
  const form = useRef<HTMLFormElement>(null),
    promptInput = useRef<HTMLTextAreaElement>(null);
  const dialog = useRef<HTMLDialogElement>(null),
    requestId = useRef(crypto.randomUUID());
  const [prompt, setPrompt] = useState(''),
    [cwd, setCwd] = useState(''),
    [title, setTitle] = useState(target.title ?? ''),
    [bypass, setBypass] = useState(false),
    [sandbox, setSandbox] = useState('workspace-write');
  const [model, setModel] = useState(target.model ?? ''),
    [effort, setEffort] = useState(target.reasoningEffort ?? '');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [record, setRecord] = useState<ExecutionRecord | null>(null);
  useEffect(() => {
    dialog.current?.showModal();
    promptInput.current?.focus();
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
  const identityFields = (
    <>
      <label>
        Task title
        <input
          disabled={busy || !!record}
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
        {target.sessionId && <small>Optional; defaults to the saved session’s directory.</small>}
        <input
          disabled={busy || !!record}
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
    </>
  );
  const promptField = (
    <>
      <label>
        Your prompt
        <textarea
          disabled={busy || !!record}
          ref={promptInput}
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
    </>
  );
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
          <p>Sends one prompt to Codex on the connected machine.</p>
        </header>
        <div className="detail-body">
          <form
            className="run-form"
            ref={form}
            onKeyDown={(event) => {
              if (
                (event.ctrlKey || event.metaKey) &&
                event.key === 'Enter' &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                if (!busy && !record) form.current?.requestSubmit();
              }
            }}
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
                    model: auth.canConfigureModels ? model || undefined : undefined,
                    reasoningEffort: auth.canConfigureModels ? effort || undefined : undefined,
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
              <p className="follow-up-context">
                <strong>{target.title ?? 'Saved Codex session'}</strong>
                <span>Continues this session and reuses its saved project directory.</span>
              </p>
            )}
            {!target.sessionId && identityFields}
            {promptField}
            <small>Codex is asked to maintain a plan and report progress by default.</small>
            {auth.canConfigureModels ? (
              <ModelControls
                model={model}
                effort={effort}
                cwd={cwd}
                sessionId={target.sessionId}
                disabled={busy || !!record}
                onChange={(nextModel, nextEffort) => {
                  setModel(nextModel);
                  setEffort(nextEffort);
                  requestId.current = crypto.randomUUID();
                }}
              />
            ) : (
              <small>
                Update this machine’s Codex Status service to choose model and reasoning settings.
              </small>
            )}
            {target.sessionId && (
              <details className="run-options">
                <summary>Title and project options</summary>
                {identityFields}
              </details>
            )}
            <label className="bypass-choice">
              <input
                type="checkbox"
                disabled={busy || !!record}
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
                  disabled={busy || !!record}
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
              <div className="run-submit">
                <button className="primary-button" disabled={busy}>
                  {busy ? 'Submitting…' : target.sessionId ? 'Send follow-up' : 'Run task'}
                </button>
                <small>Ctrl / ⌘ + Enter to send</small>
              </div>
            )}
          </form>
        </div>
      </div>
    </dialog>
  );
}
