import { RunSummary } from './RunSummary.js';
import { isCoordinationWait } from '../shared/events.js';
import { NativeWorkers } from './NativeWorkers.js';
import { formatReportTiming } from '../shared/time-remaining.js';
import { ThreadIdentity } from './ThreadIdentity.js';
import { EnrollmentButton } from './CoordinationPanel.js';
import { RenameSession } from './RenameSession.js';
import React, { useEffect, useRef, useState } from 'react';
import {
  connection,
  hasActiveExecution,
  type Collector,
  type Status,
  type Task,
  type TaskEvent,
} from '../shared/events.js';
import { useApiClient } from './ApiContext.js';
import { Markdown } from './Markdown.js';
import { FoldingControls, useExchangeFolding } from './ExchangeFolding.js';
import { useExchangeEditor, type OpenHistoryReply } from './ExchangeButton.js';
import { RequestExchange } from './RequestExchange.js';
import { taskExchanges } from './exchanges.js';
import { TaskQuestions } from './QuestionForm.js';
import { RetryTaskButton } from './RetryTaskButton.js';
import type { ResumeTarget } from './RunForm.js';
import { StopButton } from './StopButton.js';
import { SteerButton, SteerForm } from './SteerButton.js';
import { reviewAction } from './task-actions.js';
import { ModelSettings, settingsSummary } from './ModelSettings.js';
import { ConversationHistory } from './ConversationHistory.js';

const labels: Record<Status, string> = {
  running: 'In progress',
  needs_input: 'Input requested',
  review: 'Review outcome',
  waiting_for_workers: 'Waiting for workers',
  worker_update_queued: 'Worker update queued',
  failed: 'Failed',
  interrupted: 'Monitoring interrupted',
  stopped: 'Stopped',
  completed: 'Completed',
};
export function Icon({ name, size = 20 }: { name: string; size?: number }) {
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
export function duration(ms: number) {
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
  stale,
}: {
  task: Task;
  collector?: Collector;
  now: number;
  timeout: number;
  stale?: boolean;
}) {
  const state = stale ? 'unknown' : connection(collector, now, timeout);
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
      {stale
        ? 'Waiting for a fresh update'
        : state === 'connected'
          ? 'Collector online'
          : state === 'offline'
            ? 'Collector offline'
            : 'Connection unknown'}
    </span>
  );
}
export function TaskCard({
  task: t,
  collector,
  now,
  timeout,
  stale,
  observedAt = now,
  onOpen,
  onFollowUp,
  followUpReason,
  onRetry,
  review,
  onReview,
  reviewBusy,
  reviewError,
  canStop,
  canPasteFilePaths,
  connectionType,
  connectionWarning,
  openDisabled,
  openLabel = 'View details',
}: {
  task: Task;
  collector?: Collector;
  now: number;
  timeout: number;
  stale?: boolean;
  observedAt?: number;
  onOpen: () => void;
  onFollowUp?: (text?: string) => void;
  followUpReason?: string;
  onRetry?: (target: ResumeTarget) => void;
  review?: ReturnType<typeof reviewAction>;
  onReview?: () => void;
  reviewBusy?: string | null;
  reviewError?: string;
  canStop?: boolean;
  canPasteFilePaths?: boolean;
  connectionType?: 'Local' | 'Remote';
  connectionWarning?: string;
  openDisabled?: boolean;
  openLabel?: string;
}) {
  const { machineName } = useApiClient();
  const completed = t.milestones?.filter((m) => m.completed) ?? [];
  const remaining = t.milestones?.filter((m) => !m.completed) ?? [];
  const [liveInputOpen, setLiveInputOpen] = useState(false);
  const compact = !!t.coordination && t.coordination.role !== 'coordinator';
  const canControlRun = !!canStop && hasActiveExecution(t);
  return (
    <article
      data-participant-role={t.coordination?.role}
      className={`task-card ${compact ? 'participant-card' : ''} ${t.status === 'needs_input' ? 'attention-card' : ''} ${liveInputOpen ? 'live-input-expanded' : ''}`}
      data-task-id={t.id}
    >
      <div className="card-top">
        {t.coordination && <span className="participant-role">{t.coordination.role}</span>}
        {!compact && (
          <div
            className={`project-icon ${t.project.length % 3 === 0 ? 'lavender' : t.project.length % 3 === 1 ? 'blue' : ''}`}
          >
            <Icon name="terminal" size={19} />
          </div>
        )}
        <span className="project-name">{t.project}</span>
        {t.demo && <span className="demo-label">DEMO</span>}
        <Badge status={t.status} />
      </div>
      <button className="card-title" onClick={onOpen} disabled={openDisabled}>
        {t.title}
      </button>
      {!compact && (
        <>
          <p className="objective" title={t.objective}>
            {t.objective}
          </p>
          <p className="model-summary" title={settingsSummary(t.modelSettings)}>
            {settingsSummary(t.modelSettings)}
          </p>
        </>
      )}
      <div className="stage">
        <span className="eyebrow">CURRENT STAGE</span>
        <strong title={t.stage}>{t.stage}</strong>
      </div>
      {t.reportTiming ? (
        <div className="time-remaining report-timing">
          <span>
            {t.reportTiming.pending ? 'TIME TO WORKER REPORTS' : 'WORKER REPORT DELIVERY'}
          </span>
          <strong>{formatReportTiming(t.reportTiming, now)}</strong>
        </div>
      ) : (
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
          {!compact && t.nextCheckpointIn && (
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
      )}
      {!compact && !t.reportTiming && (
        <p className="progress-text" title={t.latestProgress ?? undefined}>
          <Markdown inline>
            {t.latestProgress ?? 'Waiting for a meaningful progress update.'}
          </Markdown>
        </p>
      )}
      {t.coordination?.role === 'coordinator' && (
        <NativeWorkers collector={t.collectorId} parent={t.coordination.coordinator} />
      )}
      <TaskQuestions
        task={t}
        canControlRun={canControlRun}
        onFollowUp={followUpReason ? undefined : onFollowUp}
      />
      {!compact && (
        <>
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
              {t.validation
                ? `Validation: ${t.validation}`
                : `Outcome: ${t.outcome ?? 'Not provided'}`}
            </p>
          )}
        </>
      )}
      <div className="card-meta">
        {(!compact || connectionType) && (
          <span className="card-machine">
            <Icon name="machine" size={13} />
            {machineName ?? t.machine}
            {connectionType && ` · ${connectionType}`}
          </span>
        )}
        {t.threadId && (
          <span
            title={
              'Cumulative session tokens · measured ' +
              (t.sessionTokenMeasuredAt
                ? new Date(t.sessionTokenMeasuredAt).toLocaleString()
                : 'at an unknown time')
            }
          >
            {compact ? 'Session tokens' : 'Tokens'}:{' '}
            {t.sessionTokenUsage == null ? 'Unavailable' : t.sessionTokenUsage.toLocaleString()}
          </span>
        )}
        {!compact && (
          <>
            <span title="Time between launcher start and end; ongoing runs use the current time">
              <Icon name="clock" size={13} />
              {duration((t.endedAt ? Date.parse(t.endedAt) : now) - Date.parse(t.startedAt))}{' '}
              elapsed
            </span>
            <span>{duration(now - Date.parse(t.activityAt))} since activity</span>
          </>
        )}
      </div>
      {connectionWarning && <p className="warning">{connectionWarning}</p>}
      <footer className="card-footer">
        <Connection
          task={t}
          collector={collector}
          now={observedAt}
          timeout={timeout}
          stale={stale}
        />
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
            {canControlRun && t.questionControl ? 'Answer question' : openLabel}{' '}
            <Icon name="chevron" size={14} />
          </button>
          {onRetry && <RetryTaskButton task={t} onOpen={onRetry} />}
          {onFollowUp && (!onRetry || t.threadId) && (
            <button
              className="follow-up-button"
              onClick={() => onFollowUp()}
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
export function TaskDetail({
  task,
  canSummarizeRuns,
  onEdited,
  now,
  canCoordinate,
  close,
  onRename,
  onFollowUp,
  followUpReason,
  onRetry,
  review,
  onReview,
  reviewBusy,
  reviewError,
  canStop,
  canPasteFilePaths,
}: {
  task: Task;
  now: number;
  canCoordinate?: boolean;
  canSummarizeRuns?: boolean;
  onEdited?: OpenHistoryReply;
  close: () => void;
  onRename?: (name: string) => void;
  onFollowUp?: (text?: string) => void;
  followUpReason?: string;
  onRetry?: (target: ResumeTarget) => void;
  review?: ReturnType<typeof reviewAction>;
  onReview?: () => void;
  reviewBusy?: string | null;
  reviewError?: string;
  canStop?: boolean;
  canPasteFilePaths?: boolean;
}) {
  const { api, isAvailable, connectionLabel, connectionScope, machineName } = useApiClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState('timeline');
  const [before, setBefore] = useState<number | null>(null);
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [liveInputOpen, setLiveInputOpen] = useState(false);
  const canControlRun = !!canStop && hasActiveExecution(task);
  const folding = useExchangeFolding();
  const editor = useExchangeEditor(task.collectorId, task.threadId, onEdited);
  const timelineKey = task.id + ':' + (task.historyRevision ?? '');
  const timelineCache = useRef<{ taskId: string; events: TaskEvent[] }>({
    taskId: task.id,
    events: [],
  });
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    if (tab === 'conversation') return;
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
        const cached =
          timelineCache.current.taskId === timelineKey ? timelineCache.current.events : [];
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
          timelineCache.current = { taskId: timelineKey, events: merged };
          setPage({ ...newest, events: merged, nextCursor: null });
        }
      } catch (cause) {
        if (!abort.signal.aborted) setError((cause as Error).message);
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    })();
    return () => abort.abort();
  }, [api, task.id, task.lastSeq, timelineKey, before, tab]);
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
      className="task-dialog reading-dialog"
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
          <div className="detail-title-row">
            <h2 id="detail-title">{task.title}</h2>
            {onRename && task.threadId && !task.demo && (
              <RenameSession
                key={task.threadId}
                session={{ id: task.threadId, title: task.title, collectorId: task.collectorId }}
                onSaved={onRename}
              />
            )}
          </div>
          {connectionLabel && <p className="connection-route">{connectionLabel}</p>}
          <Badge status={task.status} />
          {canCoordinate && task.threadId && !task.demo && (
            <EnrollmentButton
              key={connectionScope() + task.threadId}
              session={{ thread: task.threadId, title: task.title }}
            />
          )}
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
          {onRetry && (
            <div className="detail-follow-up">
              <RetryTaskButton task={task} onOpen={onRetry} />
            </div>
          )}
          {onFollowUp && (!onRetry || task.threadId) && (
            <div className="detail-follow-up">
              <button
                className="follow-up-button"
                onClick={() => onFollowUp()}
                disabled={!!followUpReason}
              >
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
          {!isAvailable() && (
            <p className="warning" role="status">
              This PC is unavailable. Showing the last received details; actions will be available
              when it reconnects.
            </p>
          )}
          {canSummarizeRuns && task.endedAt && !task.demo && !isCoordinationWait(task.status) && (
            <RunSummary
              key={connectionScope() + timelineKey + '/' + task.lastSeq}
              taskId={task.id}
              seq={task.lastSeq}
            />
          )}
          <TaskQuestions
            task={task}
            canControlRun={canControlRun}
            onFollowUp={followUpReason ? undefined : onFollowUp}
          />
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
              {task.reportTiming ? (
                <>
                  <dt>
                    {task.reportTiming.pending
                      ? 'Time to worker reports'
                      : 'Worker report delivery'}
                  </dt>
                  <dd>{formatReportTiming(task.reportTiming, now)}</dd>
                </>
              ) : (
                <>
                  <dt>Time remaining (Codex report)</dt>
                  <dd>
                    {task.timeRemaining ?? 'Not reported for this run'}
                    {task.timeRemainingAt && (
                      <small> · reported {new Date(task.timeRemainingAt).toLocaleString()}</small>
                    )}
                  </dd>
                </>
              )}
              {!task.reportTiming && task.nextCheckpointIn && (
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
              <dd>{task.input ?? 'No pending input reported.'}</dd>
              <dt>Outcome / latest Codex message</dt>
              <dd className="task-outcome">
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
            {[
              'timeline',
              ...(task.threadId && !task.demo ? ['conversation'] : []),
              'commands',
              'files',
              'errors',
            ].map((t) => (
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
                {t === 'conversation' ? 'Conversation history' : t}
              </button>
            ))}
          </div>
          {tab === 'conversation' && task.threadId ? (
            <ConversationHistory
              key={timelineKey}
              exchangeButton={editor.button}
              collectorId={task.collectorId}
              sessionId={task.threadId}
            />
          ) : (
            <div className="timeline" aria-busy={loading}>
              {tab === 'timeline' && task.threadId && !task.demo && (
                <p className="muted">
                  This timeline shows activity recorded by Codex Status.{' '}
                  <button onClick={() => setTab('conversation')}>Read previous conversation</button>{' '}
                  to see saved messages from this session.
                  {onEdited && ' Use Conversation history to revert or fork older exchanges.'}
                </p>
              )}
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
                    const start = exchange.entries.find((e) => e.data.kind === 'started')?.data;
                    const turnId = start?.kind === 'started' && start.turnId;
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
                        actions={turnId && editor.button?.(turnId)}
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
                                <time dateTime={event.at}>
                                  {new Date(event.at).toLocaleString()}
                                </time>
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
          )}
          <ThreadIdentity
            threadId={task.threadId}
            machine={task.machine}
            collector={task.collectorId}
            cwd={task.workingDirectory ?? task.modelSettings?.observed?.workingDirectory}
          />
          <p className="detail-footnote">
            Task ID <code>{task.id}</code>
            <br />
            Codex runs on {machineName ?? task.machine}.{' '}
            {onRetry && !task.threadId
              ? 'Use Retry to start a new attempt.'
              : onFollowUp
                ? 'Use Follow up to continue this session.'
                : 'Connect to its service to send another prompt.'}
          </p>
        </div>
      </div>
      {editor.dialog}
    </dialog>
  );
}
