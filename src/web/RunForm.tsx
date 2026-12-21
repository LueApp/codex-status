import { useEffect, useId, useRef, useState } from 'react';
import { useApiClient } from './ApiContext.js';
import type { AuthState } from './transport.js';
import {
  isGitRepositoryError,
  runSettingsSchema,
  type ExecutionRecord,
  type RunSettings,
} from '../shared/execution.js';
import { promptTitle } from '../shared/titles.js';
import { ModelControls } from './ModelControls.js';
import { Attachments } from './Attachments.js';
import type { UploadedTransfer } from '../shared/uploads.js';
import type { Attachment } from '../shared/attachments.js';
import { DirectoryField } from './DirectoryField.js';
import { rememberDirectory } from './recent-directories.js';
import { usePathPaste } from './use-path-paste.js';
import type { RunSettings as ModelRunSettings } from '../shared/models.js';
import type { Task } from '../shared/events.js';
import { Markdown } from './Markdown.js';
import { ConversationHistory } from './ConversationHistory.js';

export interface ResumeTarget {
  retry?: { settings?: RunSettings; uploads: UploadedTransfer[]; error: string; note: string };
  replyDraft?: string;
  historyNote?: string;
  sessionId?: string;
  title?: string;
  model?: string;
  reasoningEffort?: string;
  cwd?: string;
  response?: { taskId: string; text: string };
}

export function taskResumeTarget(task: Task, replyDraft?: string): ResumeTarget {
  const text = task.outcome || task.latestProgress;
  return {
    ...(replyDraft && { replyDraft }),
    sessionId: task.threadId ?? undefined,
    title: task.title,
    cwd: task.workingDirectory,
    model: task.modelSettings?.observed?.model ?? task.modelSettings?.requestedModel ?? undefined,
    reasoningEffort:
      task.modelSettings?.observed?.reasoningEffort ??
      task.modelSettings?.requestedReasoningEffort ??
      undefined,
    response: text ? { taskId: task.id, text } : undefined,
  };
}

export function RunForm({
  auth,
  target,
  onClose,
  onTask,
  onReplySent,
  taskDirectories = [],
}: {
  auth: AuthState;
  target: ResumeTarget;
  onClose: () => void;
  onTask: (id: string) => void;
  onReplySent: () => void;
  taskDirectories?: string[];
}) {
  const { api, connectionScope, isAvailable, connectionLabel, machineName } = useApiClient();
  const available = isAvailable();
  const referenceId = useId();
  const canReadReference = !!target.sessionId && !!(target.response || auth.collectorId);
  const [reference, setReference] = useState<'unopened' | 'open' | 'closed'>(() =>
    target.response && window.matchMedia('(min-width: 800px)').matches ? 'open' : 'unopened',
  );
  const reading = reference === 'open';
  const form = useRef<HTMLFormElement>(null),
    promptInput = useRef<HTMLTextAreaElement>(null);
  const dialog = useRef<HTMLDialogElement>(null),
    requestId = useRef(crypto.randomUUID());
  const [uploads, setUploads] = useState<UploadedTransfer[]>(target.retry?.uploads ?? []);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [readingAttachments, setReadingAttachments] = useState(false);
  const [prompt, setPrompt] = useState(target.replyDraft ?? ''),
    [cwdOverride, setCwdOverride] = useState<string | undefined>(undefined),
    [savedCwd, setSavedCwd] = useState(target.cwd ?? ''),
    [title, setTitle] = useState(target.title ?? ''),
    [bypass, setBypass] = useState(target.retry?.settings?.bypass ?? false),
    [skipGitRepoCheck, setSkipGitRepoCheck] = useState(
      target.retry?.settings?.skipGitRepoCheck ?? false,
    ),
    [sandbox, setSandbox] = useState<string>(target.retry?.settings?.sandbox ?? 'workspace-write');
  const [model, setModel] = useState(target.model ?? ''),
    [effort, setEffort] = useState(target.reasoningEffort ?? '');
  const [serviceTier, setServiceTier] = useState<
    NonNullable<ModelRunSettings['requestedServiceTier']> | ''
  >(target.retry?.settings?.serviceTier ?? '');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(target.retry?.error ?? ''),
    [record, setRecord] = useState<ExecutionRecord | null>(null);
  const [failedRecord, setFailedRecord] = useState<ExecutionRecord | null>(null);
  const pathPaste = usePathPaste(!!auth.canPasteFilePaths, busy || !!record, (value) => {
    setPrompt(value);
    requestId.current = crypto.randomUUID();
  });
  const rememberSettings = !!target.sessionId && !!auth.canRememberRunSettings;
  const settingsLoaded = useRef(false);
  const [settingsReady, setSettingsReady] = useState(!rememberSettings),
    [settingsError, setSettingsError] = useState(''),
    [settingsRetry, setSettingsRetry] = useState(0);
  useEffect(() => {
    if (!rememberSettings || settingsLoaded.current) return;
    const abort = new AbortController();
    setSettingsReady(false);
    setSettingsError('');
    api<{ replySettings: unknown; replyWorkspace?: string }>(
      `/api/executions?sessionId=${encodeURIComponent(target.sessionId!)}`,
      {
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]),
      },
    )
      .then((result) => {
        if (abort.signal.aborted) return;
        const saved =
          result.replySettings === null ? null : runSettingsSchema.parse(result.replySettings);
        if (result.replyWorkspace) setCwdOverride((previous) => previous ?? result.replyWorkspace);
        setBypass(saved?.bypass ?? false);
        setSkipGitRepoCheck(saved?.skipGitRepoCheck ?? false);
        setSandbox(saved?.sandbox ?? 'workspace-write');
        setServiceTier(saved?.serviceTier ?? '');
        settingsLoaded.current = true;
        setSettingsReady(true);
      })
      .catch(() => {
        if (!abort.signal.aborted)
          setSettingsError('Could not load this session’s reply settings. Retry before sending.');
      });
    return () => abort.abort();
  }, [rememberSettings, target.sessionId, settingsRetry]);
  const cwd = cwdOverride ?? (target.retry ? target.cwd : undefined) ?? savedCwd;
  type Workspace = { group: string; cwd: string; occupied: number };
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [handoff, setHandoff] = useState('');
  useEffect(() => {
    if (target.sessionId || !available) return;
    const abort = new AbortController();
    api<{ workspaces?: Workspace[] }>('/api/coordination?workspaces=1', { signal: abort.signal })
      .then((result) => {
        if (!abort.signal.aborted) setWorkspaces(result.workspaces ?? []);
      })
      .catch(() => {}); // Older services still enforce ownership at launch.
    return () => abort.abort();
  }, [available, target.sessionId]);
  const workspace =
    !target.sessionId && (bypass || sandbox === 'workspace-write')
      ? workspaces.find((w) => w.cwd === cwd.replace(/\/+$/, ''))
      : undefined;
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    if (target.sessionId || target.retry) promptInput.current?.focus();
    else form.current?.querySelector<HTMLInputElement>('[aria-label="Working directory"]')?.focus();
    return () => element?.close();
  }, []);
  useEffect(() => {
    if (!record) return;
    if (record.status === 'failed') {
      setError(record.error ?? 'Codex could not start. Check the session and folder, then retry.');
      setFailedRecord(record);
      setRecord(null);
      requestId.current = crypto.randomUUID();
    } else if (
      target.sessionId &&
      record.taskId &&
      (record.turnStarted === true ||
        (record.turnStarted === undefined && ['running', 'ended'].includes(record.status)))
    ) {
      onClose();
      onReplySent();
    }
  }, [record, target.sessionId, onClose, onReplySent]);
  useEffect(() => {
    if (
      !record ||
      !['starting', 'running'].includes(record.status) ||
      record.turnStarted === true ||
      (record.turnStarted === undefined && record.taskId)
    )
      return;
    const abort = new AbortController();
    let stopped = false,
      pending = false;
    const timer = setInterval(() => {
      if (pending) return;
      pending = true;
      api<{ executions: ExecutionRecord[] }>('/api/executions', { signal: abort.signal })
        .then((r) => {
          const current = r.executions.find((e) => e.id === record.id);
          if (current && !stopped)
            setRecord((previous) => (previous?.id === record.id ? current : previous));
        })
        .catch(() => {})
        .finally(() => {
          pending = false;
        });
    }, 1000);
    return () => {
      stopped = true;
      abort.abort();
      clearInterval(timer);
    };
  }, [record]);
  const identityFields = (
    <>
      <label>
        Task title
        <input
          disabled={!available || busy || !!record}
          aria-label="Task title"
          value={title}
          onChange={(e) => {
            setTitle(e.target.value);
            requestId.current = crypto.randomUUID();
          }}
          placeholder={promptTitle(prompt) || 'Leave blank to use the first line of your prompt'}
          maxLength={500}
        />
      </label>
    </>
  );
  const promptField = (
    <>
      <label>
        Your prompt
        <textarea
          disabled={!available || busy || !!record}
          ref={promptInput}
          aria-label="Your prompt"
          required
          maxLength={64000}
          rows={7}
          value={prompt}
          onKeyDown={pathPaste.onKeyDown}
          onPaste={pathPaste.onPaste}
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
      {pathPaste.canPaste && (
        <small className="small-help">
          Ctrl+Shift+V pastes copied file paths. Ctrl+V attaches files.
        </small>
      )}
      {pathPaste.reading && (
        <p role="status" className="small-help">
          Reading copied file paths…
        </p>
      )}
      {pathPaste.error && (
        <p role="alert" className="warning">
          {pathPaste.error}
        </p>
      )}
    </>
  );
  const directoryField = (
    <DirectoryField
      value={cwd}
      onChange={(path) => {
        setCwdOverride(path);
        setHandoff('');
        requestId.current = crypto.randomUUID();
      }}
      onSaved={setSavedCwd}
      sessionId={target.sessionId}
      canBrowse={!!auth.canBrowseDirectories}
      collectorId={auth.collectorId}
      taskDirectories={taskDirectories}
      machine={machineName ?? auth.machine ?? 'Connected machine'}
      disabled={!available || busy || !!record}
    />
  );
  const settingsFields = (
    <>
      {target.sessionId && directoryField}
      {auth.canConfigureModels ? (
        <ModelControls
          model={model}
          effort={effort}
          serviceTier={serviceTier}
          onServiceTierChange={(value) => {
            setServiceTier(value);
            requestId.current = crypto.randomUUID();
          }}
          cwd={cwd}
          sessionId={target.sessionId}
          disabled={!available || busy || !!record}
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
      <label className="bypass-choice">
        <input
          type="checkbox"
          disabled={!available || busy || !!record || !settingsReady}
          checked={bypass}
          onChange={(e) => {
            setBypass(e.target.checked);
            setHandoff('');
            requestId.current = crypto.randomUUID();
          }}
        />
        Bypass approvals and sandbox
      </label>
      <small>This passes --dangerously-bypass-approvals-and-sandbox to Codex.</small>
      {auth.canSkipGitRepoCheck && (
        <>
          <label className="bypass-choice">
            <input
              type="checkbox"
              checked={skipGitRepoCheck}
              disabled={!available || busy || !!record || !settingsReady}
              onChange={(e) => {
                setSkipGitRepoCheck(e.target.checked);
                requestId.current = crypto.randomUUID();
              }}
            />
            Allow this run outside a Git repository
          </label>
          <small>
            Only use for a folder you trust. Skips the Git check; your sandbox and approval settings
            still apply.
          </small>
        </>
      )}
      {!bypass && (
        <label>
          Sandbox
          <select
            aria-label="Sandbox"
            disabled={!available || busy || !!record || !settingsReady}
            value={sandbox}
            onChange={(e) => {
              setSandbox(e.target.value);
              setHandoff('');
              requestId.current = crypto.randomUUID();
            }}
          >
            <option value="workspace-write">Allow changes inside the project</option>
            <option value="read-only">Read only</option>
          </select>
        </label>
      )}
      {auth.canRememberRunSettings && (
        <small>
          These choices are saved when you send and reused for replies to this session. You can turn
          them off here.
        </small>
      )}
    </>
  );
  return (
    <dialog
      ref={dialog}
      className={`task-dialog run-dialog${reading ? ' reading-dialog' : ''}`}
      onCancel={onClose}
      aria-labelledby="run-title"
    >
      <div className="detail-shell">
        <header className="detail-header">
          <div className="detail-top">
            <span className="eyebrow">
              CONNECTED MACHINE · {machineName ?? auth.machine ?? 'CODEX'}
            </span>
            {canReadReference && (
              <button
                className="reference-toggle"
                aria-expanded={reading}
                aria-controls={referenceId}
                onClick={() => setReference(reading ? 'closed' : 'open')}
              >
                {reading ? 'Hide' : 'Show'} {target.response ? 'response' : 'conversation'}
              </button>
            )}
            <button className="icon-button" aria-label="Close run form" onClick={onClose}>
              ✕
            </button>
          </div>
          <h2 id="run-title">
            {target.retry
              ? 'Retry task'
              : target.sessionId
                ? 'Reply to this session'
                : 'Start a Codex task'}
          </h2>
          {connectionLabel && <p className="connection-route">{connectionLabel}</p>}
          {target.retry ? (
            <p>
              {target.sessionId
                ? 'Retry in the same Codex session.'
                : 'Start a new attempt on this machine.'}{' '}
              {target.retry.note}
            </p>
          ) : (
            !target.sessionId && <p>Sends one prompt to Codex on the connected machine.</p>
          )}
        </header>
        {canReadReference && (
          <section
            id={referenceId}
            className="reply-reference"
            aria-label={target.response ? 'Previous response' : 'Saved conversation'}
            hidden={!reading}
            tabIndex={0}
          >
            {reference !== 'unopened' &&
              (target.response ? (
                <>
                  <h3>Previous response</h3>
                  <Markdown response imageScope={{ taskId: target.response.taskId }}>
                    {target.response.text}
                  </Markdown>
                </>
              ) : (
                <ConversationHistory
                  collectorId={auth.collectorId!}
                  sessionId={target.sessionId!}
                />
              ))}
          </section>
        )}
        <div className="detail-body">
          {!available && (
            <p className="warning" role="status">
              This PC is unavailable. Your draft is kept here until it reconnects.
            </p>
          )}
          <form
            className="run-form"
            ref={form}
            onInvalidCapture={(event) => {
              let parent = (event.target as HTMLElement).closest('details');
              while (parent) {
                parent.open = true;
                parent = parent.parentElement?.closest('details') ?? null;
              }
            }}
            onKeyDown={(event) => {
              if (
                (event.ctrlKey || event.metaKey) &&
                event.key === 'Enter' &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                if (available && !busy && !record && settingsReady) form.current?.requestSubmit();
              }
            }}
            onSubmit={async (e) => {
              e.preventDefault();
              if (
                !available ||
                !settingsReady ||
                readingAttachments ||
                pathPaste.reading ||
                busy ||
                record
              )
                return;
              setBusy(true);
              setError('');
              setFailedRecord(null);
              try {
                const result = await api<ExecutionRecord>('/api/executions', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    id: requestId.current,
                    mode: target.sessionId ? 'resume' : 'new',
                    sessionId: target.sessionId,
                    ...(workspace && !workspace.occupied && workspace.group === handoff
                      ? { workspaceHandoff: handoff }
                      : {}),
                    prompt,
                    ...(attachments.length ? { attachments } : {}),
                    ...(uploads.length ? { uploadIds: uploads.map((upload) => upload.id) } : {}),
                    cwd: (target.sessionId && !target.retry ? cwdOverride : cwd) || undefined,
                    title: title || undefined,
                    bypass,
                    ...(auth.canSkipGitRepoCheck ? { skipGitRepoCheck } : {}),
                    sandbox,
                    model: auth.canConfigureModels ? model || undefined : undefined,
                    reasoningEffort: auth.canConfigureModels ? effort || undefined : undefined,
                    serviceTier: auth.canConfigureModels ? serviceTier || undefined : undefined,
                  }),
                });
                if (!target.sessionId && !['failed', 'unknown'].includes(result.status))
                  rememberDirectory(connectionScope(), cwd);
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
                <strong title={target.title}>{target.title ?? 'Saved Codex session'}</strong>
                <span title={cwd}>
                  {cwd ? `Start in: ${cwd}` : 'Continues in the saved session folder.'}
                </span>
              </p>
            )}
            {!target.sessionId && (
              <>
                {identityFields}
                {directoryField}
              </>
            )}
            {target.historyNote && (
              <p role="status" className="history-note">
                {target.historyNote}
              </p>
            )}
            {auth.canAttachFiles ? (
              <Attachments
                items={attachments}
                retainedUploads={target.retry?.uploads}
                canUpload={!!auth.canUploadFiles}
                uploads={uploads}
                onUploaded={(value) => {
                  setUploads(value);
                  requestId.current = crypto.randomUUID();
                }}
                disabled={!available || busy || !!record}
                onReading={setReadingAttachments}
                onChange={(items) => {
                  setAttachments(items);
                  requestId.current = crypto.randomUUID();
                }}
              >
                {promptField}
              </Attachments>
            ) : (
              promptField
            )}
            {rememberSettings &&
              (settingsError ? (
                <div className="warning" role="alert">
                  <p>{settingsError}</p>
                  <button type="button" onClick={() => setSettingsRetry((value) => value + 1)}>
                    Retry settings
                  </button>
                </div>
              ) : (
                <small role="status">
                  {settingsReady
                    ? `Reply settings: Bypass ${bypass ? 'on' : 'off'} · ${skipGitRepoCheck ? 'Non-Git allowed' : 'Git check on'}${bypass ? '' : sandbox === 'read-only' ? ' · Read only' : ' · Project changes allowed'}`
                    : 'Loading saved reply settings…'}
                </small>
              ))}
            {!target.sessionId && (
              <>
                <small>Codex is asked to maintain a plan and report progress by default.</small>
                {settingsFields}
                {workspace &&
                  (workspace.occupied ? (
                    <p className="warning">
                      A temporary session owns this folder. Resume that session or return the
                      workspace in Manage enrollment.
                    </p>
                  ) : (
                    <>
                      <label className="bypass-choice">
                        <input
                          type="checkbox"
                          checked={handoff === workspace.group}
                          disabled={!available || busy || !!record}
                          onChange={(e) => {
                            setHandoff(e.target.checked ? workspace.group : '');
                            requestId.current = crypto.randomUUID();
                          }}
                        />
                        Temporarily hand this workspace to the new session
                      </label>
                      <small>
                        Close independent writers first. Starting this task holds the coordinator
                        and other enrolled writers here until you return the workspace in Manage
                        enrollment. This session uses the settings above.
                      </small>
                    </>
                  ))}
              </>
            )}
            {error && (
              <div className="warning run-error" role="alert">
                <p>
                  {isGitRepositoryError(error)
                    ? 'Codex rejected this folder because the Git-repository check is enabled. Choose a Git project folder, or select “Allow this run outside a Git repository” for a folder you trust.'
                    : error}
                </p>
                {isGitRepositoryError(error) && !auth.canSkipGitRepoCheck && (
                  <p>
                    Update the machine service to enable the option for a trusted non-Git folder.
                  </p>
                )}
                {failedRecord?.turnStarted && (
                  <p>The turn had already started. Inspect its progress before retrying.</p>
                )}
                {failedRecord?.taskId && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onTask(failedRecord.taskId!);
                    }}
                  >
                    View failed attempt
                  </button>
                )}
              </div>
            )}
            {record ? (
              <div className="launch-result">
                <strong>
                  {record.status === 'failed'
                    ? 'Run could not start'
                    : record.status === 'unknown'
                      ? 'Run state needs inspection'
                      : target.sessionId
                        ? 'Starting Codex…'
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
                <button
                  className="primary-button"
                  disabled={
                    !available || busy || readingAttachments || pathPaste.reading || !settingsReady
                  }
                >
                  {busy
                    ? 'Submitting…'
                    : target.retry
                      ? 'Retry task'
                      : target.sessionId
                        ? 'Send reply'
                        : 'Run task'}
                </button>
                <small>Ctrl / ⌘ + Enter to send</small>
              </div>
            )}
            {target.sessionId && !record && (
              <details
                className="run-options reply-settings"
                open={isGitRepositoryError(error) || undefined}
              >
                <summary>Session settings</summary>
                {settingsFields}
              </details>
            )}
          </form>
        </div>
      </div>
    </dialog>
  );
}
