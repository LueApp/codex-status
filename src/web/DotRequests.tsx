import { useId, useState } from 'react';
import type {
  DecisionReceipt,
  DotOverview,
  DotReview,
  SessionPermission,
} from '../shared/coordination.js';
import { StopButton } from './StopButton.js';
import { useApiClient } from './ApiContext.js';
import { useCoordinationRead } from './useCoordinationRead.js';

export const permissionLabels: Record<SessionPermission, string> = {
  'read-only': 'Read only',
  'workspace-write': 'Project write access',
  'full-access': 'Full access (no sandbox)',
};

const stateLabels: Record<string, string> = {
  approval: 'Awaiting approval',
  delegated: 'Delegated to worker',
  completed: 'Completed',
  rejected: 'Declined',
  ended: 'Coordinator turn ended',
  'needs-report': 'Awaiting coordinator report',
  'needs-setup': 'Setup needed',
  unknown: 'Needs inspection',
  question: 'Needs an answer',
  result: 'Result ready',
  ready: 'Ready for review',
  accepted: 'Accepted',
  cancelled: 'Cancelled',
};
function label(status: string) {
  return stateLabels[status] ?? status.charAt(0).toUpperCase() + status.slice(1);
}

function respondentLabel(answer: DecisionReceipt) {
  if (answer.via === 'coordinator') return 'Coordinator';
  if (answer.via === 'dashboard') return 'Dashboard operator';
  if (answer.reportedRespondent === 'user') return 'User (reported by Dot)';
  if (answer.reportedRespondent === 'dot') return 'Dot (self-reported)';
  return 'Via Dot · respondent unspecified';
}

export function DotOverviewCard({
  summary,
  machine,
  stale,
  onDecision,
}: {
  summary: DotOverview;
  machine?: string;
  stale: boolean;
  onDecision?: () => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const { project, approvals, latest } = summary;
  const attention = approvals || summary.stops;
  const client = useApiClient();
  const unavailable = stale || !client.isAvailable();
  return (
    <section
      className={'dot-overview' + (attention ? ' dot-pending' : '')}
      aria-label={'Dot · ' + project + (machine ? ' on ' + machine : '')}
    >
      <div className="dot-strip">
        <div>
          <strong>Dot · {project}</strong>
          {machine && <span> · {machine}</span>}
          <div className="dot-status">
            {unavailable ? (
              'Updates unavailable'
            ) : summary.stops ? (
              summary.stops + ' stop requested'
            ) : approvals ? (
              approvals + ' awaiting approval'
            ) : summary.waitingForWriter?.length ? (
              'Waiting for session access · ' + summary.waitingForWriter.join(', ')
            ) : latest ? (
              <>
                <bdi>{latest.key}</bdi> · {label(latest.status)}
              </>
            ) : (
              'No requests yet'
            )}
          </div>
        </div>
        <button
          className={attention && !open ? 'primary-button' : 'browse-button'}
          aria-controls={id}
          aria-expanded={open && !unavailable}
          disabled={unavailable}
          onClick={() => setOpen(!open)}
        >
          {open && !unavailable
            ? 'Close requests'
            : attention
              ? 'Review requests'
              : 'View requests'}
        </button>
      </div>
      <div id={id}>
        {open && !unavailable && <Review summary={summary} onDecision={onDecision} />}
      </div>
    </section>
  );
}

function Review({ summary, onDecision }: { summary: DotOverview; onDecision?: () => void }) {
  const { api } = useApiClient();
  const { group, project } = summary;
  const [before, setBefore] = useState<number>();
  const { data, error, replace } = useCoordinationRead<DotReview>(
    '/api/coordination?dot=' + encodeURIComponent(group) + (before ? '&before=' + before : ''),
  );
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState('');
  async function decide(seq: number, action: 'approve' | 'reject') {
    setIssue('');
    setBusy(true);
    try {
      replace(
        await api<DotReview>('/api/coordination/dot-decision', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ group, seq, action, compact: true }),
        }),
      );
      setBefore(undefined);
      onDecision?.();
    } catch (e) {
      setIssue((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (error)
    return (
      <p role="alert" className="warning">
        {error}
      </p>
    );
  if (!data) return <p>Loading requests…</p>;
  if (data.group !== group || data.dot?.project !== project)
    return <p role="alert">Project changed. Refresh Overview.</p>;
  return (
    <>
      {issue && (
        <p role="alert" className="warning">
          {issue}
        </p>
      )}
      {data.paused && (
        <p className="warning">
          Dispatch paused. Approved requests will wait for this group to resume.
        </p>
      )}
      <DotRequests view={data} busy={busy} decide={decide} />
      {data.dot.backlog && (before || data.dot.backlog.nextBefore) && (
        <div className="dot-actions">
          {before && (
            <button className="browse-button" onClick={() => setBefore(undefined)}>
              Newest open requests
            </button>
          )}
          {data.dot.backlog.nextBefore && (
            <button
              className="browse-button"
              onClick={() => setBefore(data.dot?.backlog?.nextBefore ?? undefined)}
            >
              Older open requests
            </button>
          )}
        </div>
      )}
    </>
  );
}

export function DotRequests({
  view,
  busy,
  decide,
}: {
  view: DotReview;
  busy: boolean;
  decide: (seq: number, action: 'approve' | 'reject') => void;
}) {
  const { dot, coordinatorFolder, coordinatorAccess } = view;
  if (!dot) return null;
  // Only skip the second dialog for an ordinary, sandboxed, unpaused approval.
  const standard =
    !!dot.workers &&
    dot.mode === 'review' &&
    !view.paused &&
    view.coordinatorAccess === 'workspace-write' &&
    !!dot.permissions &&
    Object.values(dot.permissions).every((p) => p.permission !== 'full-access' && !p.pending);
  const pending =
    dot.backlog?.items.filter((item) => !dot.requests.some((r) => r.key === item.key)) ?? [];
  return (
    <section className="dot-requests" aria-label="Dot requests">
      <h3>Dot · {dot.project ?? 'Disconnected'}</h3>
      <p>
        {dot.mode === 'direct'
          ? 'Direct dispatch enabled'
          : dot.assignmentPolicy === 'automatic'
            ? 'New Dot assignments queue automatically. Permission changes still need review.'
            : dot.mode === 'review'
              ? 'Start requests in Dot. Review them here before dispatch.'
              : 'Reconnect before approving work'}
      </p>
      {dot.waitingForWriter?.length ? (
        <p className="warning" role="status">
          Waiting for another app to release the {dot.waitingForWriter.join(', ')} session. Close
          the session in Desktop or the CLI. Queued work resumes automatically.
        </p>
      ) : null}
      {dot.permissions &&
        Object.values(dot.permissions).some((i) => i.permission === 'full-access') && (
          <p className="warning">
            This group includes sessions with full access. They can read or change files outside
            this project.
          </p>
        )}
      {dot.stops?.map((s) => (
        <div key={s.execution} className="dot-brief warning">
          <p>
            <strong>
              Stop requested · <bdi>{s.key}</bdi>
            </strong>
            <br />
            {s.target} is still active. Stopping preserves existing edits.
          </p>
          <div className="dot-actions">
            <StopButton control={{ id: s.execution, stopping: s.stopping }} />
          </div>
        </div>
      ))}
      {dot.requests.length > 0 && (
        <p>
          Coordinator folder <code>{coordinatorFolder}</code> ·{' '}
          {coordinatorAccess && permissionLabels[coordinatorAccess]}
        </p>
      )}
      {dot.requests.map((r) => (
        <div key={r.seq} className="dot-brief">
          <strong>
            <bdi>{r.key}</bdi>
          </strong>{' '}
          · {label(r.state)}
          {r.followUpTo && (
            <p>
              Follow-up to <bdi>{r.followUpTo}</bdi>
            </p>
          )}
          <pre dir="auto">{r.brief}</pre>
          <div className="dot-actions">
            {r.state === 'approval' && (
              <button
                className="primary-button"
                disabled={busy || !dot.mode}
                onClick={() => {
                  if (
                    (standard && !r.followUpTo) ||
                    window.confirm(
                      'Send ' +
                        r.key +
                        ' to the enrolled coordinator for ' +
                        dot.project +
                        ' using its saved permissions?',
                    )
                  )
                    decide(r.seq, 'approve');
                }}
              >
                Approve and queue
              </button>
            )}
            <button
              className="browse-button"
              disabled={busy}
              onClick={() => decide(r.seq, 'reject')}
            >
              Decline request
            </button>
          </div>
        </div>
      ))}
      {!dot.requests.length && <p>No requests awaiting approval or queued.</p>}
      {!!dot.workers?.length && (
        <div className="dot-roster">
          <h4>Workers</h4>
          {dot.workers.map((w) => (
            <div key={w.session} className="dot-worker">
              <div>
                <strong>
                  {label(w.role)} · {w.session.slice(-6)}
                </strong>{' '}
                · {permissionLabels[w.permission]}
                {w.task && (
                  <div>
                    <bdi>{w.task}</bdi> · revision {w.revision}
                  </div>
                )}
              </div>
              <div>
                <strong>{label(w.state)}</strong>
                {w.queued > 0 && w.state !== 'queued' && ' · ' + w.queued + ' queued'}
                {['running', 'starting', 'queued'].includes(w.state) && (
                  <div>{w.eta ?? 'No current estimate'}</div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      {pending.length > 0 && (
        <div className="dot-results">
          <h4>Unfinished work</h4>
          {pending.map((item) => (
            <details key={item.seq}>
              <summary>
                <bdi>{item.key}</bdi> · {label(item.status)}
              </summary>
              {item.parent && (
                <p>
                  Follow-up to <bdi>{item.parent}</bdi>
                </p>
              )}
              <p dir="auto">{item.brief}</p>
              {item.checkpoint && (
                <p>
                  <strong>Saved decisions and next steps</strong>
                  <br />
                  {item.checkpoint}
                </p>
              )}
              {item.decision && <p>{item.decision}</p>}
            </details>
          ))}
        </div>
      )}
      {!!dot.decisionHistory?.length && (
        <div className="dot-results">
          <h4>Recent live answers</h4>
          {dot.decisionHistory.map((answer) => (
            <details key={answer.decision}>
              <summary>
                <bdi>{answer.task}</bdi> · r{answer.revision} · {respondentLabel(answer)}{' '}
                <time dateTime={new Date(answer.answeredAt).toISOString()}>
                  {new Date(answer.answeredAt).toLocaleString()}
                </time>
              </summary>
              <p>
                Request <bdi>{answer.key}</bdi> · Asked by {label(answer.role)}{' '}
                {answer.session.slice(-6)}
                <br />
                Decision <code>{answer.decision}</code>
              </p>
            </details>
          ))}
        </div>
      )}
      {!!dot.results?.length && (
        <div className="dot-results">
          <h4>Recent coordinator updates</h4>
          {dot.results.map((result) => (
            <details key={result.seq}>
              <summary>
                <bdi>{result.key}</bdi> · {label(result.status)}{' '}
                <time dateTime={new Date(result.at).toISOString()}>
                  {new Date(result.at).toLocaleString()}
                </time>
              </summary>
              <p dir="auto">{result.text}</p>
            </details>
          ))}
        </div>
      )}
    </section>
  );
}
