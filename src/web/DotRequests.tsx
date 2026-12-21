import { useId, useState } from 'react';
import type { DotOverview, DotReview, SessionPermission } from '../shared/coordination.js';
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
};
function label(status: string) {
  return stateLabels[status] ?? status.charAt(0).toUpperCase() + status.slice(1);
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
  const client = useApiClient();
  const unavailable = stale || !client.isAvailable();
  return (
    <section
      className={'dot-overview' + (approvals ? ' dot-pending' : '')}
      aria-label={'Dot · ' + project + (machine ? ' on ' + machine : '')}
    >
      <div className="dot-strip">
        <div>
          <strong>Dot · {project}</strong>
          {machine && <span> · {machine}</span>}
          <div className="dot-status">
            {unavailable ? (
              'Updates unavailable'
            ) : approvals ? (
              approvals + ' awaiting approval'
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
          className={approvals && !open ? 'primary-button' : 'browse-button'}
          aria-controls={id}
          aria-expanded={open && !unavailable}
          disabled={unavailable}
          onClick={() => setOpen(!open)}
        >
          {open && !unavailable
            ? 'Close requests'
            : approvals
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
  const { data, error, replace } = useCoordinationRead<DotReview>(
    '/api/coordination?dot=' + encodeURIComponent(group),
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
  return (
    <section className="dot-requests" aria-label="Dot requests">
      <h3>Dot · {dot.project ?? 'Disconnected'}</h3>
      <p>
        {dot.mode === 'direct'
          ? 'Direct dispatch enabled'
          : dot.mode === 'review'
            ? 'Start requests in Dot. Review them here before dispatch.'
            : 'Reconnect before approving work'}
      </p>
      {dot.permissions &&
        Object.values(dot.permissions).some((i) => i.permission === 'full-access') && (
          <p className="warning">
            This group includes sessions with full access. They can read or change files outside
            this project.
          </p>
        )}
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
          <pre dir="auto">{r.brief}</pre>
          <div className="dot-actions">
            {r.state === 'approval' && (
              <button
                className="primary-button"
                disabled={busy || !dot.mode}
                onClick={() => {
                  if (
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
