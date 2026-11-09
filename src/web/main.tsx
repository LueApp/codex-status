import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  attention,
  connection,
  type Collector,
  type Snapshot,
  type Status,
  type Task,
  type TaskEvent,
  hasActiveExecution,
} from '../shared/events.js';
import 'katex/dist/katex.min.css';
import './style.css';
import './landing.css';
import { api, subscribe, clearSession, target, setTarget, type AuthState } from './transport.js';
import { recoverAuthentication } from './auth-recovery.js';
import { Landing } from './Landing.js';
import { Markdown } from './Markdown.js';
import { FoldingControls, useExchangeFolding } from './ExchangeFolding.js';
import { RequestExchange } from './RequestExchange.js';
import { taskExchanges } from './exchanges.js';
import { RemotePanel } from './RemoteControl.js';
import { RemoteOverview } from './RemoteOverview.js';
import { accountOverviewSelected, selectAccountOverview } from './remote-account.js';
import { RunForm, type ResumeTarget } from './RunForm.js';
import { Sessions } from './Sessions.js';
import { LocationPicker } from './LocationPicker.js';
import { StopButton } from './StopButton.js';
import { SteerButton, SteerForm } from './SteerButton.js';
import { followUpAction, isOpenTask, reviewAction } from './task-actions.js';
import { ModelSettings, settingsSummary } from './ModelSettings.js';
import { ServiceUpdate } from './ServiceUpdate.js';
import { DesktopNotifications } from './DesktopNotifications.js';
import { notificationsEnabled } from './task-notifications.js';

const focusReadingKey = 'codex-status:focus-reading';
function focusReadingEnabled() {
  try {
    return localStorage.getItem(focusReadingKey) !== '0';
  } catch {
    return true;
  }
}

const labels: Record<Status, string> = {
  running: 'In progress',
  needs_input: 'Input requested',
  review: 'Review outcome',
  failed: 'Failed',
  interrupted: 'Monitoring interrupted',
  stopped: 'Stopped',
  completed: 'Completed',
};
function Icon({ name, size = 20 }: { name: string; size?: number }) {
  const paths: Record<string, React.ReactNode> = {
    grid: (
      <>
        <rect x="3" y="3" width="7" height="7" rx="1.5" />
        <rect x="14" y="3" width="7" height="7" rx="1.5" />
        <rect x="3" y="14" width="7" height="7" rx="1.5" />
        <rect x="14" y="14" width="7" height="7" rx="1.5" />
      </>
    ),
    pulse: <path d="M2 12h5l3-8 4 16 3-8h5" />,
    machine: (
      <>
        <rect x="3" y="4" width="18" height="12" rx="2" />
        <path d="M8 21h8m-4-5v5" />
      </>
    ),
    chevron: <path d="m9 5 7 7-7 7" />,
    check: <path d="m5 12 4 4L19 6" />,
    clock: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </>
    ),
    search: (
      <>
        <circle cx="10.5" cy="10.5" r="6.5" />
        <path d="m16 16 5 5" />
      </>
    ),
    alert: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v6m0 3h.01" />
      </>
    ),
    terminal: (
      <>
        <path d="m5 7 5 5-5 5m8 0h6" />
        <rect x="1" y="2" width="22" height="20" rx="4" />
      </>
    ),
    close: <path d="m6 6 12 12M6 18 18 6" />,
    book: (
      <>
        <path d="M4 3h13a3 3 0 0 1 3 3v15H6a3 3 0 0 1-3-3V6a3 3 0 0 1 1-3Zm-1 15a3 3 0 0 1 3-3h14" />
      </>
    ),
  };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name] ?? paths.grid}
    </svg>
  );
}
function duration(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

function Badge({ status }: { status: Status }) {
  return (
    <span className={`badge ${status}`}>
      <span className="dot" />
      {labels[status]}
    </span>
  );
}
function Connection({
  task,
  collector,
  now,
  timeout,
}: {
  task: Task;
  collector?: Collector;
  now: number;
  timeout: number;
}) {
  const state = connection(collector, now, timeout);
  return (
    <span
      className={`connection ${state}`}
      title={
        collector?.lastHeartbeat
          ? `Collector heartbeat: ${new Date(collector.lastHeartbeat).toLocaleString()}`
          : 'No collector heartbeat received'
      }
    >
      <span className="dot" />
      {task.demo ? 'Demo · ' : ''}
      {state === 'connected'
        ? 'Collector online'
        : state === 'offline'
          ? 'Collector offline'
          : 'Connection unknown'}
    </span>
  );
}
function TaskCard({
  task: t,
  collector,
  now,
  timeout,
  onOpen,
  onFollowUp,
  followUpReason,
  review,
  onReview,
  reviewBusy,
  reviewError,
  canStop,
  canPasteFilePaths,
  openDisabled,
  openLabel = 'View details',
}: {
  task: Task;
  collector?: Collector;
  now: number;
  timeout: number;
  onOpen: () => void;
  onFollowUp?: () => void;
  followUpReason?: string;
  review?: ReturnType<typeof reviewAction>;
  onReview?: () => void;
  reviewBusy?: string | null;
  reviewError?: string;
  canStop?: boolean;
  canPasteFilePaths?: boolean;
  openDisabled?: boolean;
  openLabel?: string;
}) {
  const completed = t.milestones?.filter((m) => m.completed) ?? [];
  const remaining = t.milestones?.filter((m) => !m.completed) ?? [];
  const [liveInputOpen, setLiveInputOpen] = useState(false);
  const canControlRun = !!canStop && hasActiveExecution(t);
  return (
    <article
      className={`task-card ${t.status === 'needs_input' ? 'attention-card' : ''} ${liveInputOpen ? 'live-input-expanded' : ''}`}
      data-task-id={t.id}
    >
      <div className="card-top">
        <div
          className={`project-icon ${t.project.length % 3 === 0 ? 'lavender' : t.project.length % 3 === 1 ? 'blue' : ''}`}
        >
          <Icon name="terminal" size={19} />
        </div>
        <span className="project-name">{t.project}</span>
        {t.demo && <span className="demo-label">DEMO</span>}
        <Badge status={t.status} />
      </div>
      <button className="card-title" onClick={onOpen} disabled={openDisabled}>
        {t.title}
      </button>
      <p className="objective" title={t.objective}>
        {t.objective}
      </p>
      <p className="model-summary" title={settingsSummary(t.modelSettings)}>
        {settingsSummary(t.modelSettings)}
      </p>
      <div className="stage">
        <span className="eyebrow">CURRENT STAGE</span>
        <strong title={t.stage}>{t.stage}</strong>
      </div>
      <div
        className="time-remaining"
        title={
          t.timeRemainingAt
            ? `Codex reported this at ${new Date(t.timeRemainingAt).toLocaleString()}`
            : 'Codex has not reported a time assessment for this run'
        }
      >
        <span>TIME REMAINING · CODEX REPORT</span>
        <strong>{t.timeRemaining ?? 'Not reported yet'}</strong>
        {t.nextCheckpointIn && (
          <div
            className="next-checkpoint"
            title={
              t.nextCheckpointAt
                ? `Codex reported this at ${new Date(t.nextCheckpointAt).toLocaleString()}`
                : undefined
            }
          >
            <span>NEXT CHECKPOINT IN · CODEX REPORT</span>
            <strong>{t.nextCheckpointIn}</strong>
          </div>
        )}
      </div>
      <p className="progress-text" title={t.latestProgress ?? undefined}>
        <Markdown inline>
          {t.latestProgress ?? 'Waiting for a meaningful progress update.'}
        </Markdown>
      </p>
      <div
        className="milestones"
        title={
          t.demo
            ? 'Example plan from demo data'
            : t.planSource === 'message'
              ? 'Milestones reported by Codex through structured progress messages'
              : 'Milestones are provided by Codex’s native plan'
        }
      >
        {t.milestones ? (
          <>
            <span className="milestone-count">
              <Icon name="check" size={14} />
              {completed.length} completed <span>·</span> {remaining.length} remaining
            </span>
            {completed.length > 0 && (
              <p title={completed.at(-1)!.text}>Done: {completed.at(-1)!.text}</p>
            )}
            <p
              title={[
                ...completed.map((m) => `Done: ${m.text}`),
                ...remaining.map((m) => `Remaining: ${m.text}`),
              ].join('\n')}
            >
              {remaining[0]
                ? `Next: ${remaining[0].text}`
                : 'All provided milestones are marked complete.'}
            </p>
          </>
        ) : (
          <>
            <span className="muted">
              {t.progressRequested && t.status === 'running'
                ? 'Plan requested · waiting for Codex'
                : 'Milestones not provided'}
            </span>
            <p>
              {t.progressRequested && t.status !== 'running'
                ? 'Codex did not provide a structured plan.'
                : 'No milestone report available.'}
            </p>
          </>
        )}
      </div>
      <div className={`input-strip ${t.input ? 'requested' : ''}`}>
        {t.input ? (
          <>
            <Icon name="alert" size={15} />
            <span title={t.input}>{t.input}</span>
          </>
        ) : (
          <>
            <span className="small-circle" />
            <span>Input request: not reported</span>
          </>
        )}
      </div>
      {(t.status === 'completed' || t.validation) && (
        <p className="result-line" title={t.validation ?? t.outcome ?? ''}>
          {t.validation ? `Validation: ${t.validation}` : `Outcome: ${t.outcome ?? 'Not provided'}`}
        </p>
      )}
      <div className="card-meta">
        <span>
          <Icon name="machine" size={13} />
          {t.machine}
        </span>
        <span title="Time between launcher start and end; ongoing runs use the current time">
          <Icon name="clock" size={13} />
          {duration((t.endedAt ? Date.parse(t.endedAt) : now) - Date.parse(t.startedAt))} elapsed
        </span>
        <span>{duration(now - Date.parse(t.activityAt))} since activity</span>
      </div>
      <footer className="card-footer">
        <Connection task={t} collector={collector} now={now} timeout={timeout} />
        <div className="card-actions">
          {canControlRun && t.stopControl && (
            <StopButton key={`stop-${t.stopControl.id}`} control={t.stopControl} />
          )}
          {canControlRun && t.steerControl?.available && (
            <SteerButton
              key={`steer-${t.steerControl.id}`}
              control={t.steerControl}
              open={liveInputOpen}
              onOpenChange={setLiveInputOpen}
            />
          )}
          <button onClick={onOpen} disabled={openDisabled}>
            {openLabel} <Icon name="chevron" size={14} />
          </button>
          {onFollowUp && (
            <button
              className="follow-up-button"
              onClick={onFollowUp}
              disabled={!!followUpReason}
              title={followUpReason ?? 'Send another prompt in this session'}
            >
              Follow up
            </button>
          )}
          {review && onReview && (
            <button
              className="review-button"
              onClick={onReview}
              disabled={!!reviewBusy || !!review.reason}
              title={
                review.reason ??
                (review.action === 'done'
                  ? 'Move to Finished. Does not stop Codex or change validation results.'
                  : 'Move back to Active without starting Codex.')
              }
            >
              {reviewBusy === t.id ? 'Saving…' : review.label}
            </button>
          )}
        </div>
      </footer>
      {liveInputOpen && canControlRun && t.steerControl?.available && (
        <SteerForm
          className="card-live-input-form"
          canPasteFilePaths={canPasteFilePaths}
          control={t.steerControl}
          onClose={() => setLiveInputOpen(false)}
        />
      )}
      {reviewError && (
        <p className="review-inline-error" role="alert">
          {reviewError}
        </p>
      )}
    </article>
  );
}
type Page = { events: TaskEvent[]; nextCursor: number | null; omitted: number };
function eventLabel({ data }: TaskEvent) {
  switch (data.kind) {
    case 'created':
      return 'You · request';
    case 'user-message':
      return 'You';
    case 'progress':
      return 'Codex';
    case 'input':
      return 'Codex · input requested';
    case 'report':
      return 'Local report';
    default:
      return data.kind.replaceAll('-', ' ');
  }
}
function EventContent({ e }: { e: TaskEvent }) {
  const d = e.data;
  switch (d.kind) {
    case 'created':
      return <Markdown>{d.objective}</Markdown>;
    case 'settings':
      return <ModelSettings settings={d.settings} />;
    case 'thread':
      return <p className="mono">Thread {d.threadId}</p>;
    case 'started':
      return <p>Codex turn started.</p>;
    case 'progress':
    case 'input':
      return (
        <Markdown response imageScope={{ taskId: e.taskId }}>
          {d.text}
        </Markdown>
      );
    case 'user-message':
      return (
        <>
          <small>Sent to the active turn</small>
          <Markdown>{d.text}</Markdown>
        </>
      );
    case 'error':
    case 'notice':
      return <p className="preserve-text">{d.text}</p>;
    case 'review':
      return (
        <p>
          {d.action === 'done'
            ? 'Marked done in the dashboard. Recorded results are unchanged.'
            : 'Reopened in the dashboard. No Codex run was started.'}
        </p>
      );
    case 'report':
      return (
        <>
          <Markdown response imageScope={{ taskId: e.taskId }}>
            {d.text}
          </Markdown>
          <small>Reported locally{d.status ? ` · ${labels[d.status]}` : ''}</small>
          {d.validation && <p>Validation: {d.validation}</p>}
        </>
      );
    case 'plan':
      return (
        <ul className="plan-list">
          {d.milestones.map((m, i) => (
            <li key={i}>
              <span>{m.completed ? '✓' : '○'}</span>
              {m.text}
            </li>
          ))}
        </ul>
      );
    case 'command':
      return (
        <>
          <pre className="command">{d.command}</pre>
          <div className="command-status">
            {d.status}
            {d.exitCode !== null ? ` · exit ${d.exitCode}` : ''}
          </div>
          {d.output && <pre className="output">{d.output}</pre>}
          {d.truncated && <small>Output omitted or truncated by collector limits.</small>}
        </>
      );
    case 'files':
      return (
        <>
          <p>File changes · {d.status}</p>
          <ul className="file-list">
            {d.changes.map((c, i) => (
              <li key={i}>
                <span>{c.kind}</span>
                <code>{c.path}</code>
              </li>
            ))}
          </ul>
        </>
      );
    case 'turn-ended':
      return (
        <p>
          {d.failed
            ? `Turn failed: ${d.message ?? 'No details provided'}`
            : 'Model turn ended. Overall task completion is not confirmed.'}
        </p>
      );
    case 'run-ended':
      return (
        <p>
          {d.stopped
            ? 'Codex run stopped by user. Changes already made are kept.'
            : d.interrupted
              ? 'Launcher interrupted. Codex execution state may be unknown.'
              : `Codex process ended with exit code ${d.exitCode ?? 'unknown'}.`}
        </p>
      );
  }
}
function TaskDetail({
  task,
  close,
  onFollowUp,
  followUpReason,
  review,
  onReview,
  reviewBusy,
  reviewError,
  canStop,
  canPasteFilePaths,
}: {
  task: Task;
  close: () => void;
  onFollowUp?: () => void;
  followUpReason?: string;
  review?: ReturnType<typeof reviewAction>;
  onReview?: () => void;
  reviewBusy?: string | null;
  reviewError?: string;
  canStop?: boolean;
  canPasteFilePaths?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState('timeline');
  const [before, setBefore] = useState<number | null>(null);
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [liveInputOpen, setLiveInputOpen] = useState(false);
  const canControlRun = !!canStop && hasActiveExecution(task);
  const folding = useExchangeFolding();
  const timelineCache = useRef<{ taskId: string; events: TaskEvent[] }>({
    taskId: task.id,
    events: [],
  });
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setError('');
    void (async () => {
      try {
        if (tab !== 'timeline') {
          setPage(
            await api<Page>(`/api/tasks/${task.id}/events${before ? `?before=${before}` : ''}`, {
              signal: abort.signal,
            }),
          );
          return;
        }
        const cached = timelineCache.current.taskId === task.id ? timelineCache.current.events : [];
        const known = new Set(cached.map((event) => event.id));
        const newest = await api<Page>(`/api/tasks/${task.id}/events?limit=100`, {
          signal: abort.signal,
        });
        const events = [...newest.events];
        let part = newest;
        // Load through the oldest retained request on first open; live refreshes
        // stop as soon as they overlap the already loaded stream.
        while (part.nextCursor && !part.events.some((event) => known.has(event.id))) {
          part = await api<Page>(
            `/api/tasks/${task.id}/events?limit=100&before=${part.nextCursor}`,
            { signal: abort.signal },
          );
          events.push(...part.events);
        }
        const byId = new Map([...cached, ...events].map((event) => [event.id, event]));
        const retainedFrom = (newest.events[0]?.seq ?? 0) - 999;
        const merged = [...byId.values()]
          .filter((event) => event.seq >= retainedFrom)
          .sort((a, b) => b.seq - a.seq);
        if (!abort.signal.aborted) {
          timelineCache.current = { taskId: task.id, events: merged };
          setPage({ ...newest, events: merged, nextCursor: null });
        }
      } catch (cause) {
        if (!abort.signal.aborted) setError((cause as Error).message);
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    })();
    return () => abort.abort();
  }, [task.id, task.lastSeq, before, tab]);
  const exchanges = tab === 'timeline' ? taskExchanges(page?.events ?? []) : [];
  const visible = page?.events.filter(
    (e) =>
      tab === 'timeline' ||
      (tab === 'commands'
        ? e.data.kind === 'command'
        : tab === 'files'
          ? e.data.kind === 'files'
          : e.data.kind === 'error' || (e.data.kind === 'turn-ended' && e.data.failed)),
  );
  return (
    <dialog
      ref={dialog}
      className="task-dialog"
      onCancel={close}
      onClick={(e) => {
        if (e.target === dialog.current) close();
      }}
      aria-labelledby="detail-title"
    >
      <div className="detail-shell">
        <header className="detail-header">
          <div className="detail-top">
            <span className="eyebrow">TASK DETAILS {task.demo && '· DEMO DATA'}</span>
            <button className="icon-button" onClick={close} aria-label="Close details">
              <Icon name="close" />
            </button>
          </div>
          <h2 id="detail-title">{task.title}</h2>
          <Badge status={task.status} />
          {canControlRun && task.stopControl && (
            <StopButton key={`stop-${task.stopControl.id}`} control={task.stopControl} />
          )}
          {canControlRun && task.steerControl?.available && (
            <SteerButton
              key={`steer-${task.steerControl.id}`}
              control={task.steerControl}
              open={liveInputOpen}
              onOpenChange={setLiveInputOpen}
            />
          )}
          {liveInputOpen && canControlRun && task.steerControl?.available && (
            <SteerForm
              className="detail-live-input-form"
              canPasteFilePaths={canPasteFilePaths}
              control={task.steerControl}
              onClose={() => setLiveInputOpen(false)}
            />
          )}
          <p>{task.objective}</p>
          {onFollowUp && (
            <div className="detail-follow-up">
              <button className="follow-up-button" onClick={onFollowUp} disabled={!!followUpReason}>
                Follow up
              </button>
              <small>
                {followUpReason ?? 'Continue this task with another prompt in the same session.'}
              </small>
            </div>
          )}
          {review && onReview && (
            <div className="detail-review">
              <button
                className="review-button"
                disabled={!!reviewBusy || !!review.reason}
                onClick={onReview}
              >
                {reviewBusy === task.id ? 'Saving…' : review.label}
              </button>
              {reviewError && (
                <p className="warning" role="alert">
                  {reviewError}
                </p>
              )}
              <small>
                {review.reason ??
                  (review.action === 'done'
                    ? 'Move this task to Finished after reviewing the result.'
                    : 'Return to Active without starting Codex.')}
              </small>
            </div>
          )}
        </header>
        <div className="detail-body">
          <section className="detail-summary">
            <span className="eyebrow">WHERE THINGS STAND</span>
            <h3>{task.stage}</h3>
            <Markdown response imageScope={{ taskId: task.id }}>
              {task.latestProgress ?? 'No progress update provided.'}
            </Markdown>
            <ModelSettings settings={task.modelSettings} />
            <p className="muted">
              Codex runtime: {task.codexVersion ?? 'Not recorded for this run'}
            </p>
            <p className="working-directory">
              Working directory: <code>{task.workingDirectory ?? 'Not provided'}</code>
            </p>
            <dl>
              <dt>Time remaining (Codex report)</dt>
              <dd>
                {task.timeRemaining ?? 'Not reported for this run'}
                {task.timeRemainingAt && (
                  <small> · reported {new Date(task.timeRemainingAt).toLocaleString()}</small>
                )}
              </dd>
              {task.nextCheckpointIn && (
                <>
                  <dt>Next checkpoint in (Codex report)</dt>
                  <dd>
                    {task.nextCheckpointIn}
                    {task.nextCheckpointAt && (
                      <small> · reported {new Date(task.nextCheckpointAt).toLocaleString()}</small>
                    )}
                  </dd>
                </>
              )}
              <dt>Input requested</dt>
              <dd>
                {task.input ?? 'Not reported. Exec does not provide interactive approval prompts.'}
              </dd>
              <dt>Outcome / latest Codex message</dt>
              <dd>
                <Markdown response imageScope={{ taskId: task.id }}>
                  {task.outcome ?? 'Not provided'}
                </Markdown>
              </dd>
              <dt>Validation</dt>
              <dd>
                {task.validation ??
                  'Not provided. Successful commands alone do not confirm validation.'}
              </dd>
            </dl>
            {task.milestones && (
              <>
                <h4>Reported milestones</h4>
                <p className="muted">
                  {task.demo
                    ? 'This is an example plan from demo data.'
                    : task.planSource === 'message'
                      ? 'Codex reported these milestones through the structured-message fallback. Ordinary prose and command output do not create milestones.'
                      : 'These milestones come from Codex’s native plan updates. The launcher requests a plan for each task and follow-up.'}
                </p>
                <ul className="plan-list">
                  {task.milestones.map((m, i) => (
                    <li key={i}>
                      <span>{m.completed ? '✓' : '○'}</span>
                      {m.text}
                      <small>{m.completed ? 'Complete' : 'Remaining'}</small>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {!!task.missingEvents && (
              <p className="warning">
                {task.missingEvents} event(s) missing after queue overflow or delivery gaps. Some
                intermediate progress is unavailable.
              </p>
            )}
          </section>
          <div className="detail-tabs" role="tablist" aria-label="Event type">
            {['timeline', 'commands', 'files', 'errors'].map((t) => (
              <button
                key={t}
                role="tab"
                aria-selected={tab === t}
                onClick={() => {
                  if (tab === t) return;
                  setTab(t);
                  setBefore(null);
                  setPage(null);
                }}
              >
                {t}
              </button>
            ))}
          </div>
          <div className="timeline" aria-busy={loading}>
            {error && <p className="warning">{error}</p>}
            {page?.omitted ? (
              <p className="muted">
                {page.omitted} older event payloads expired under retention limits.
              </p>
            ) : null}
            <div className="timeline-toolbar">
              <p className="timeline-caption">
                Newest first ·{' '}
                {tab === 'timeline'
                  ? 'One group per request · activity inside each group is oldest first'
                  : 'Filtered within this page of events'}
              </p>
              {tab === 'timeline' && (
                <FoldingControls setAll={folding.setAll} disabled={!exchanges.length} />
              )}
            </div>
            {tab === 'timeline'
              ? exchanges.map((exchange) => {
                  const replies = exchange.entries.filter(
                    (event) => event.data.kind === 'progress',
                  );
                  const latest = replies.at(-1)?.data;
                  const lastActivity = exchange.entries.findLast(
                    (event) =>
                      !['created', 'user-message', 'turn-ended', 'run-ended'].includes(
                        event.data.kind,
                      ),
                  );
                  const counts = `${replies.length} replies · ${exchange.entries.filter((event) => event.data.kind === 'command').length} command events · ${exchange.entries.filter((event) => event.data.kind === 'files').length} file updates`;
                  return (
                    <RequestExchange
                      key={exchange.id}
                      request={exchange.request}
                      at={exchange.at}
                      summary={latest?.kind === 'progress' ? latest.text : undefined}
                      hasActivity={!!lastActivity}
                      counts={counts}
                      folded={folding.isFolded(exchange.id)}
                      onToggle={() => folding.toggle(exchange.id)}
                    >
                      {exchange.request && (
                        <article className="timeline-event request">
                          <div className="event-meta">
                            <span>You · request</span>
                          </div>
                          <Markdown>{exchange.request}</Markdown>
                        </article>
                      )}
                      {exchange.entries
                        .filter(
                          (event) =>
                            event.data.kind !== 'created' && event.id !== exchange.requestEventId,
                        )
                        .map((event) => (
                          <article
                            className={`timeline-event ${event.data.kind}`}
                            key={event.id}
                            data-last-activity={event === lastActivity || undefined}
                            tabIndex={event === lastActivity ? -1 : undefined}
                          >
                            <div className="event-meta">
                              <span>{eventLabel(event)}</span>
                              <time dateTime={event.at}>{new Date(event.at).toLocaleString()}</time>
                            </div>
                            <EventContent e={event} />
                          </article>
                        ))}
                    </RequestExchange>
                  );
                })
              : visible?.map((event) => (
                  <article className={`timeline-event ${event.data.kind}`} key={event.id}>
                    <div className="event-meta">
                      <span>{eventLabel(event)}</span>
                      <time dateTime={event.at}>{new Date(event.at).toLocaleString()}</time>
                    </div>
                    <EventContent e={event} />
                  </article>
                ))}
            {visible?.length === 0 && (
              <p className="empty-mini">No {tab === 'timeline' ? 'events' : tab} on this page.</p>
            )}
            {tab !== 'timeline' && (
              <div className="pagination">
                <button disabled={before === null || loading} onClick={() => setBefore(null)}>
                  Latest events
                </button>
                <button
                  disabled={!page?.nextCursor || loading}
                  onClick={() => setBefore(page!.nextCursor)}
                >
                  Older events <Icon name="chevron" size={14} />
                </button>
              </div>
            )}
          </div>
          <p className="detail-footnote">
            Task ID <code>{task.id}</code>
            <br />
            Codex runs on {task.machine}.{' '}
            {onFollowUp
              ? 'Use Follow up to continue this session.'
              : 'Connect to its service to send another prompt.'}
          </p>
        </div>
      </div>
    </dialog>
  );
}
function App() {
  const [allPCs, setAllPCs] = useState(accountOverviewSelected);
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [desktopNotifications, setDesktopNotifications] = useState(notificationsEnabled);
  const [focusReading, setFocusReading] = useState(focusReadingEnabled);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === focusReadingKey || event.key === null)
        setFocusReading(focusReadingEnabled());
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  const [feed, setFeed] = useState('connecting');
  const [clock, setClock] = useState(Date.now());
  const offset = useRef(0);
  const [view, setView] = useState('active');
  const [section, setSection] = useState('tasks');
  const [query, setQuery] = useState('');
  const [machine, setMachine] = useState('all');
  const [taskLocation, setTaskLocation] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [openedTask, setOpenedTask] = useState<Task | null>(null);
  const [taskError, setTaskError] = useState('');
  const [setup, setSetup] = useState(false);
  const previousTarget = useRef(target());
  const [connectionVersion, setConnectionVersion] = useState(0);
  const [authCheckVersion, setAuthCheckVersion] = useState(0);
  const [launch, setLaunch] = useState<ResumeTarget | null>(null);
  const [replySentAt, setReplySentAt] = useState(0);
  const [reviewBusy, setReviewBusy] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState<{ taskId: string; text: string } | null>(null);
  const [reviewNotice, setReviewNotice] = useState<{ text: string; view: string } | null>(null);
  const reviewRequests = useRef(
    new Map<string, { id: string; action: 'done' | 'reopen'; expectedSeq: number }>(),
  );
  const connectionRef = useRef(connectionVersion);
  connectionRef.current = connectionVersion;
  useEffect(() => {
    if (!selected || snapshot?.tasks.some((t) => t.id === selected)) return;
    const abort = new AbortController();
    setTaskError('');
    api<Task>(`/api/tasks/${selected}`, { signal: abort.signal })
      .then(setOpenedTask)
      .catch((cause) => {
        if (!abort.signal.aborted && cause.message !== 'Task not found')
          setTaskError(cause.message);
      });
    return () => abort.abort();
  }, [selected, snapshot?.tasks]);
  const checkAuth = () => setAuthCheckVersion((version) => version + 1);
  useEffect(() => {
    if (setup || allPCs) return;
    return recoverAuthentication(
      (next) => {
        if (!next.authenticated) clearSession();
        setAuth(next);
      },
      () => setFeed('reconnecting'),
      () => setSetup(true),
    );
  }, [setup, allPCs, connectionVersion, authCheckVersion]);
  useEffect(() => {
    const id = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    if (!auth?.authenticated || setup || allPCs) return;
    return subscribe(
      (event, data) => {
        if (event === 'snapshot') {
          const next: Snapshot = JSON.parse(data);
          offset.current = Date.parse(next.now) - Date.now();
          setSnapshot((current) =>
            !current || next.revision >= current.revision ? next : current,
          );
        }
      },
      setFeed,
      checkAuth,
      desktopNotifications,
    );
  }, [auth, setup, allPCs, connectionVersion, desktopNotifications]);
  const showOverview = () => {
    selectAccountOverview(true);
    setAllPCs(true);
    setSetup(false);
    setSelected(null);
    setLaunch(null);
    window.scrollTo(0, 0);
  };
  const connected = (next: AuthState, remoteSetup = false, taskId?: string) => {
    selectAccountOverview(false);
    setAllPCs(false);
    previousTarget.current = target();
    window.scrollTo(0, 0);
    setSection(remoteSetup ? 'machines' : 'tasks');
    setView('active');
    setQuery('');
    setMachine('all');
    setTaskLocation('');
    setAuth(next);
    setTaskError('');
    setLaunch(null);
    setSnapshot(null);
    setSelected(taskId ?? null);
    setOpenedTask(null);
    setReviewBusy(null);
    setReviewError(null);
    setReviewNotice(null);
    reviewRequests.current.clear();
    setSetup(false);
    setConnectionVersion((v) => v + 1);
  };
  if (allPCs)
    return (
      <RemoteOverview
        onConnected={(next, taskId) => connected(next, false, taskId)}
        onManage={() => {
          selectAccountOverview(false);
          setAllPCs(false);
          setSetup(true);
          location.hash = 'remote';
        }}
        renderTask={({ task, collector, now, timeout, onOpen, disabled }) => (
          <TaskCard
            task={task}
            collector={collector}
            now={now}
            timeout={timeout}
            onOpen={onOpen}
            openDisabled={disabled}
            openLabel={`Open on ${task.machine}`}
          />
        )}
      />
    );
  if (setup || (auth && !auth.authenticated))
    return (
      <Landing
        initialAddress={auth ? target() : undefined}
        onConnected={connected}
        onOverview={showOverview}
        onBack={
          auth?.authenticated && !auth.remote
            ? () => {
                setTarget(previousTarget.current);
                setSetup(false);
                setConnectionVersion((v) => v + 1);
              }
            : undefined
        }
      />
    );
  const now = clock + offset.current;
  if (!auth)
    return (
      <div className="loading-screen">
        {feed === 'reconnecting' ? (
          <>
            <p>Reconnecting to your dashboard automatically…</p>
            <button onClick={checkAuth}>Retry connection</button>
            <button onClick={() => setSetup(true)}>Connect a different machine</button>
          </>
        ) : (
          'Connecting to your dashboard…'
        )}
      </div>
    );
  const tasks = snapshot?.tasks ?? [],
    collectors = snapshot?.collectors ?? [],
    timeout = snapshot?.heartbeatTimeoutMs ?? 35000;
  const collectorFor = (t: Task) => collectors.find((c) => c.id === t.collectorId);
  const active = tasks.filter(isOpenTask);
  const needs = tasks.filter((t) => attention(t, collectorFor(t), now, timeout));
  const finished = tasks.filter((t) => ['completed', 'failed', 'interrupted'].includes(t.status));
  const viewTasks = (
    view === 'active'
      ? active
      : view === 'attention'
        ? needs
        : view === 'finished'
          ? finished
          : tasks
  ).filter((t) => machine === 'all' || t.machine === machine);
  const locationCounts = new Map<string, number>();
  for (const task of viewTasks) {
    const path = task.workingDirectory || task.project;
    locationCounts.set(path, (locationCounts.get(path) ?? 0) + 1);
  }
  const list = viewTasks
    .filter(
      (t) =>
        (!taskLocation || (t.workingDirectory || t.project) === taskLocation) &&
        `${t.title} ${t.objective} ${t.project} ${t.machine} ${t.workingDirectory ?? ''}`
          .toLowerCase()
          .includes(query.toLowerCase()),
    )
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
  const selectedTask =
    tasks.find((t) => t.id === selected) ?? (openedTask?.id === selected ? openedTask : undefined);
  const selectedFollowUp = selectedTask ? followUpAction(selectedTask, auth) : null;
  const applyReview = async (task: Task) => {
    const action = reviewAction(task, auth);
    if (!action || action.reason || reviewBusy) return;
    const version = connectionVersion;
    const previous = reviewRequests.current.get(task.id);
    const request =
      previous && previous.action === action.action && previous.expectedSeq === task.lastSeq
        ? previous
        : { id: crypto.randomUUID(), action: action.action, expectedSeq: task.lastSeq };
    reviewRequests.current.set(task.id, request);
    setReviewBusy(task.id);
    setReviewError(null);
    setReviewNotice(null);
    try {
      const result = await api<{ task: Task; revision: number }>(`/api/tasks/${task.id}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      if (
        connectionRef.current !== version ||
        reviewRequests.current.get(task.id)?.id !== request.id
      )
        return;
      setSnapshot((current) =>
        !current || current.revision > result.revision
          ? current
          : {
              ...current,
              revision: result.revision,
              tasks: current.tasks.map((t) => (t.id === task.id ? result.task : t)),
            },
      );
      setOpenedTask((current) =>
        current?.id === task.id && current.lastSeq <= result.task.lastSeq ? result.task : current,
      );
      setSelected((current) => (current === task.id ? null : current));
      const done = result.task.status === 'completed';
      setReviewNotice({
        text: done
          ? 'Marked done. Your task history is saved.'
          : request.action === 'reopen' && result.task.status === 'review'
            ? 'Task is back in Active. No Codex run was started.'
            : 'Task has newer activity. Showing its latest status.',
        view: isOpenTask(result.task) ? 'active' : 'finished',
      });
    } catch (error) {
      if (
        connectionRef.current !== version ||
        reviewRequests.current.get(task.id)?.id !== request.id
      )
        return;
      setReviewError({ taskId: task.id, text: (error as Error).message });
      // Reconcile stale tabs or a lost acknowledgment without replaying the action.
      void api<Snapshot>('/api/snapshot')
        .then((next) => {
          if (connectionRef.current === version)
            setSnapshot((current) =>
              !current || next.revision >= current.revision ? next : current,
            );
        })
        .catch(() => {});
    } finally {
      if (
        connectionRef.current === version &&
        reviewRequests.current.get(task.id)?.id === request.id
      )
        setReviewBusy((current) => (current === task.id ? null : current));
    }
  };
  const followUp = (task: Task) => {
    const action = followUpAction(task, auth);
    if (!action || action.reason || !task.threadId) return;
    setSelected(null);
    setLaunch({
      sessionId: task.threadId,
      title: task.title,
      cwd: task.workingDirectory,
      model: task.modelSettings?.observed?.model ?? task.modelSettings?.requestedModel ?? undefined,
      reasoningEffort:
        task.modelSettings?.observed?.reasoningEffort ??
        task.modelSettings?.requestedReasoningEffort ??
        undefined,
    });
  };
  return (
    <div className={`app-shell${focusReading ? ' focus-reading' : ''}`}>
      <aside className="sidebar">
        <a className="brand" href="/" aria-label="Codex Status home">
          <span className="brand-mark">
            <Icon name="pulse" />
          </span>
          codex<span className="brand-light">status</span>
        </a>
        <div className="workspace-label">PERSONAL WORKSPACE</div>
        <nav>
          {[
            ['tasks', 'grid', 'Overview'],
            ['sessions', 'terminal', 'Sessions'],
            ['machines', 'machine', 'Machines'],
            ['guide', 'book', 'Connection guide'],
          ].map(([key, icon, label]) => (
            <button
              key={key}
              className={section === key ? 'nav-active' : ''}
              onClick={() => setSection(key)}
            >
              <Icon name={icon} size={18} />
              {label}
              {key === 'tasks' && <span className="nav-count">{tasks.length}</span>}
            </button>
          ))}
          {auth.remote && (
            <button onClick={showOverview}>
              <Icon name="grid" size={18} />
              All PCs overview
            </button>
          )}
        </nav>
        <div className="sidebar-note">
          <div className="note-icon">
            <Icon name="pulse" />
          </div>
          <strong>
            Less noise.
            <br />
            More perspective.
          </strong>
          <p>Your task summaries stay in place as the details arrive.</p>
        </div>
        <div className="sidebar-bottom">
          <span className="avatar">P</span>
          <div>
            Personal dashboard
            <small>{auth.canExecute ? 'Exec tasks & monitoring' : 'Monitoring only'}</small>
          </div>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumb">
            <button className="machine-switch" onClick={() => setSetup(true)}>
              {auth.machine ?? 'Switch machine'}
            </button>{' '}
            <span>/</span>
            <strong>
              {section === 'tasks'
                ? 'Overview'
                : section === 'machines'
                  ? 'Machines'
                  : section === 'sessions'
                    ? 'Sessions'
                    : 'Connection guide'}
            </strong>
          </div>
          <span className={`feed-status ${feed}`} role="status">
            <span className="dot" />
            {feed === 'live'
              ? 'Live updates'
              : feed === 'polling'
                ? 'Updates every 5 seconds'
                : feed === 'limited'
                  ? 'Update limit reached · retrying in 1 minute'
                  : feed === 'paused'
                    ? 'Updates paused while hidden'
                    : feed === 'reconnecting'
                      ? 'Reconnecting to dashboard'
                      : 'Connecting…'}
          </span>
        </header>
        <main>
          <details className="reading-settings">
            <summary>Reading preferences</summary>
            <label>
              <input
                type="checkbox"
                checked={focusReading}
                onChange={(event) => {
                  const enabled = event.currentTarget.checked;
                  setFocusReading(enabled);
                  try {
                    localStorage.setItem(focusReadingKey, enabled ? '1' : '0');
                  } catch {
                    /* The preference still applies until this page closes. */
                  }
                }}
              />
              Focus reading for responses
            </label>
            <small>
              Clearer text, spacing, and existing emphasis in Codex responses. Saved in this
              browser.
            </small>
          </details>
          <DesktopNotifications
            key={connectionVersion}
            snapshot={snapshot}
            onEnabledChange={setDesktopNotifications}
            onOpen={(id) => {
              setSection('tasks');
              setSelected(id);
            }}
          />
          <ServiceUpdate
            key={`${connectionVersion}:${target()}`}
            auth={auth}
            activeRuns={
              tasks.filter(
                (task) => task.collectorId === auth.collectorId && !task.demo && !task.endedAt,
              ).length
            }
            onUpdated={(next) => {
              setAuth(next);
              setSnapshot(null);
              setConnectionVersion((value) => value + 1);
            }}
          />
          <div className="page-heading">
            <div>
              <div className="eyebrow">CODEX AT A GLANCE</div>
              <h1>
                {section === 'tasks'
                  ? 'Your work, in view.'
                  : section === 'machines'
                    ? 'Every machine, connected.'
                    : section === 'sessions'
                      ? 'All your Codex sessions.'
                      : 'Bring your tasks into view.'}
              </h1>
              <p>
                {section === 'tasks'
                  ? 'The big picture, without the terminal noise.'
                  : section === 'machines'
                    ? 'Collector connectivity is independent of task activity.'
                    : section === 'sessions'
                      ? 'Browse saved conversations across every connected machine.'
                      : 'Launch locally. Follow along from anywhere.'}
              </p>
            </div>
            {auth.canExecute && (
              <button className="new-task-button" onClick={() => setLaunch({})}>
                + New task
              </button>
            )}
            <div className="date-label">
              {new Date(now).toLocaleDateString(undefined, {
                weekday: 'short',
                month: 'short',
                day: 'numeric',
              })}
              <span>Personal workspace</span>
            </div>
          </div>
          {selected && !selectedTask && (
            <p className="setup-status">
              Waiting for task events from the collector…{' '}
              <button onClick={() => setSelected(null)}>Dismiss</button>
            </p>
          )}
          {taskError && <p className="warning">{taskError}</p>}
          {reviewError && !selected && !list.some((task) => task.id === reviewError.taskId) && (
            <p className="warning" role="alert">
              {reviewError.text}
            </p>
          )}
          {reviewNotice && (
            <div className="review-notice" role="status">
              <span>{reviewNotice.text}</span>
              <button
                onClick={() => {
                  setSection('tasks');
                  setView(reviewNotice.view);
                  setQuery('');
                  setMachine('all');
                  setTaskLocation('');
                  setReviewNotice(null);
                }}
              >
                {reviewNotice.view === 'finished' ? 'View Finished' : 'View Active'}
              </button>
              <button aria-label="Dismiss review notice" onClick={() => setReviewNotice(null)}>
                ×
              </button>
            </div>
          )}
          {feed === 'reconnecting' && snapshot && (
            <div className="banner warning">
              Dashboard connection interrupted. Showing the last received state while reconnecting.
            </div>
          )}
          {tasks.some((t) => t.demo) && (
            <div className="demo-banner">
              <span className="demo-label">DEMO</span>
              <span>
                Sample tasks are included for preview. Each is labeled; machine heartbeats are
                simulated.
              </span>
            </div>
          )}
          {section === 'tasks' ? (
            <>
              <div className="stats-grid">
                {[
                  {
                    name: 'In progress',
                    count: tasks.filter((t) => t.status === 'running').length,
                    icon: 'pulse',
                    tone: 'teal',
                    filter: 'active',
                  },
                  {
                    name: 'Input requested',
                    count: tasks.filter((t) => t.status === 'needs_input').length,
                    icon: 'alert',
                    tone: 'amber',
                    filter: 'attention',
                  },
                  {
                    name: 'Review outcome',
                    count: tasks.filter((t) => t.status === 'review').length,
                    icon: 'clock',
                    tone: 'purple',
                    filter: 'attention',
                  },
                  {
                    name: 'Completed',
                    count: tasks.filter((t) => t.status === 'completed').length,
                    icon: 'check',
                    tone: 'gray',
                    filter: 'finished',
                  },
                ].map((s) => (
                  <button className="stat" key={s.name} onClick={() => setView(s.filter)}>
                    <span className={`stat-icon ${s.tone}`}>
                      <Icon name={s.icon} />
                    </span>
                    <span>
                      <span className="stat-label">{s.name}</span>
                      <strong>{s.count.toString().padStart(2, '0')}</strong>
                    </span>
                  </button>
                ))}
              </div>
              <LocationPicker
                kind="tasks"
                value={taskLocation}
                disabled={!snapshot}
                locations={[...locationCounts]
                  .map(([path, count]) => ({ path, count }))
                  .sort((a, b) => a.path.localeCompare(b.path))}
                onChange={setTaskLocation}
              />
              <div className="tasks-toolbar">
                <div className="view-tabs" aria-label="Task views">
                  {[
                    ['active', 'Active', active.length],
                    ['attention', 'Needs attention', needs.length],
                    ['finished', 'Finished', finished.length],
                    ['all', 'All tasks', tasks.length],
                  ].map(([key, label, count]) => (
                    <button
                      key={key}
                      className={view === key ? 'selected' : ''}
                      aria-pressed={view === key}
                      onClick={() => setView(String(key))}
                    >
                      {label}
                      <span>{count}</span>
                    </button>
                  ))}
                </div>
                <div className="filters">
                  <label className="search">
                    <Icon name="search" size={16} />
                    <input
                      placeholder="Search tasks…"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      aria-label="Search tasks"
                    />
                  </label>
                  <select
                    value={machine}
                    onChange={(e) => {
                      setMachine(e.target.value);
                      setTaskLocation('');
                    }}
                    aria-label="Filter by machine"
                  >
                    <option value="all">All machines</option>
                    {[...new Set(tasks.map((t) => t.machine))].sort().map((m) => (
                      <option key={m}>{m}</option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="list-caption">
                <span>
                  {view === 'active'
                    ? 'Open tasks'
                    : view === 'attention'
                      ? 'Ready for your attention'
                      : view === 'finished'
                        ? 'Ended runs & reported completions'
                        : 'All monitored tasks'}
                </span>
                <span>
                  {list.length} {list.length === 1 ? 'task' : 'tasks'} · ordered by start time
                </span>
              </div>
              {snapshot?.tasksTruncated && (
                <p className="warning">
                  Showing the 500 most recently started tasks. Older tasks remain in the database.
                </p>
              )}
              <div className="task-grid">
                {list.map((t) => (
                  <TaskCard
                    key={t.id}
                    task={t}
                    collector={collectorFor(t)}
                    now={now}
                    timeout={timeout}
                    onOpen={() => setSelected(t.id)}
                    onFollowUp={followUpAction(t, auth) ? () => followUp(t) : undefined}
                    followUpReason={followUpAction(t, auth)?.reason}
                    canStop={auth.canExecute}
                    canPasteFilePaths={auth.canPasteFilePaths}
                    review={reviewAction(t, auth)}
                    reviewError={reviewError?.taskId === t.id ? reviewError.text : undefined}
                    onReview={() => void applyReview(t)}
                    reviewBusy={reviewBusy}
                  />
                ))}
              </div>
              {list.length === 0 && (
                <div className="empty-state">
                  <span>
                    <Icon name="grid" size={28} />
                  </span>
                  <h2>
                    {query || taskLocation || machine !== 'all'
                      ? 'No matching tasks'
                      : 'A clear view, ready for work.'}
                  </h2>
                  <p>
                    {query || taskLocation || machine !== 'all'
                      ? 'Try another search, location, or machine filter.'
                      : 'Tasks launched through the collector appear here. Tasks awaiting review stay open for a follow-up.'}
                  </p>
                  <button
                    onClick={() => {
                      if (query || taskLocation || machine !== 'all') {
                        setQuery('');
                        setTaskLocation('');
                        setMachine('all');
                      } else setSection('guide');
                    }}
                  >
                    {query || taskLocation || machine !== 'all'
                      ? 'Clear filters'
                      : 'Open connection guide'}
                    <Icon name="chevron" size={14} />
                  </button>
                </div>
              )}
              <p className="overview-footnote">
                <Icon name="pulse" size={14} /> Quiet doesn’t mean stuck. Activity, connection, and
                completion are tracked separately.
              </p>
            </>
          ) : section === 'sessions' ? (
            <Sessions
              collectors={collectors}
              executionCollectorId={auth.canExecute ? auth.collectorId : undefined}
              activeTaskIds={tasks
                .filter((t) => t.status === 'running' || (t.status === 'needs_input' && !t.endedAt))
                .map((t) => t.id)}
              onResume={
                auth.canExecute
                  ? (session) =>
                      setLaunch({
                        sessionId: session.id,
                        title: session.title,
                        cwd: session.cwd ?? undefined,
                        model: session.modelSettings?.model ?? undefined,
                        reasoningEffort: session.modelSettings?.reasoningEffort ?? undefined,
                      })
                  : undefined
              }
              onTask={(id) => {
                setSelected(id);
                setSection('tasks');
              }}
            />
          ) : section === 'machines' ? (
            <div className="machine-grid">
              {auth.canManageRemote && <RemotePanel supported={!!auth.canPairAccounts} />}
              {auth.remote && (
                <article className="info-card">
                  <h2>Connected remotely</h2>
                  <p>
                    You are controlling {auth.machine ?? 'this PC'} through the website relay. Keep
                    the PC awake and its service running.
                  </p>
                </article>
              )}
              {collectors.map((c) => (
                <article className="info-card" key={c.id}>
                  <Icon name="machine" size={28} />
                  <h2>{c.machine}</h2>
                  <span className={`connection ${connection(c, now, timeout)}`}>
                    <span className="dot" />
                    {connection(c, now, timeout)}
                  </span>
                  <dl>
                    <dt>Last heartbeat</dt>
                    <dd>
                      {c.lastHeartbeat
                        ? `${duration(now - Date.parse(c.lastHeartbeat))} ago`
                        : 'Never received'}
                    </dd>
                    <dt>Queued events</dt>
                    <dd>{c.queued}</dd>
                    <dt>Dropped events</dt>
                    <dd>{c.dropped}</dd>
                  </dl>
                  <small>{c.id.startsWith('demo-') ? 'DEMO · simulated machine' : c.id}</small>
                </article>
              ))}
              {collectors.length === 0 && (
                <p>
                  No collectors have sent a heartbeat. Start the collector daemon on your Codex
                  machine.
                </p>
              )}
            </div>
          ) : (
            <div className="guide">
              <article className="info-card">
                <span className="step-number">01</span>
                <h2>Connect a machine</h2>
                <p>
                  Configure its backend address and unique collector credentials in{' '}
                  <code>.collector.env</code>. Keep this file private.
                </p>
                <pre>npm run collector -- daemon</pre>
              </article>
              <article className="info-card">
                <span className="step-number">02</span>
                <h2>Launch a monitored task</h2>
                <p>
                  Submit a one-prompt new or resumed Codex exec run here, or launch it from the
                  machine’s terminal.
                </p>
                <pre>
                  {
                    'npm run collector -- new --prompt-file task.txt -- --dangerously-bypass-approvals-and-sandbox\n\nnpm run collector -- resume SESSION_ID --prompt-file follow-up.txt -- --dangerously-bypass-approvals-and-sandbox'
                  }
                </pre>
              </article>
              <article className="info-card">
                <span className="step-number">03</span>
                <h2>Follow the progress here</h2>
                <p>
                  Open a task for messages, reported milestones, commands, file changes, and errors.
                  Execution and decisions stay on the Codex machine.
                </p>
                <p>
                  Wrapped new and resumed sessions stream live updates. The Sessions page also lists
                  saved CLI, IDE, exec and archived sessions. Viewing stored history never resumes a
                  session. A finished turn still waits for outcome review.
                </p>
                <p>
                  See the project README for setup, local reports, privacy controls, and Cloudflare
                  deployment.
                </p>
              </article>
            </div>
          )}
        </main>
        <footer className="page-footer">
          <span>
            <span className="tiny-brand">⌁</span> codex status
          </span>
          <span>Built for a little more clarity.</span>
          <button
            onClick={async () => {
              if (auth.mode === 'cloudflare' && !auth.remote)
                location.href = '/cdn-cgi/access/logout';
              else {
                await api('/api/logout', { method: 'POST' });
                clearSession();
                setSetup(true);
                setAuth({ ...auth, authenticated: false });
                setSnapshot(null);
              }
            }}
          >
            Sign out
          </button>
        </footer>
      </div>
      {launch && (
        <RunForm
          auth={auth}
          target={launch}
          taskDirectories={tasks
            .filter((task) => task.collectorId === auth.collectorId && !!task.workingDirectory)
            .sort((a, b) => b.activityAt.localeCompare(a.activityAt))
            .map((task) => task.workingDirectory!)}
          onClose={() => setLaunch(null)}
          onReplySent={() => {
            setSection('tasks');
            setView('active');
            setSelected(null);
            setQuery('');
            setMachine('all');
            setTaskLocation('');
            setReplySentAt(Date.now());
          }}
          onTask={(id) => {
            setSection('tasks');
            setView('active');
            setSelected(id);
          }}
        />
      )}
      {selectedTask && (
        <TaskDetail
          task={selectedTask}
          close={() => setSelected(null)}
          onFollowUp={selectedFollowUp ? () => followUp(selectedTask) : undefined}
          followUpReason={selectedFollowUp?.reason}
          reviewError={reviewError?.taskId === selectedTask.id ? reviewError.text : undefined}
          canStop={auth.canExecute}
          canPasteFilePaths={auth.canPasteFilePaths}
          review={reviewAction(selectedTask, auth)}
          onReview={() => void applyReview(selectedTask)}
          reviewBusy={reviewBusy}
        />
      )}
      {replySentAt > 0 && clock - replySentAt < 6000 && (
        <div className="reply-toast" role="status">
          Reply submitted. Follow its progress here.
        </div>
      )}
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
