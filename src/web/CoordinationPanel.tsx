import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  coordinatorSetup,
  type GroupView,
  type Participant,
  type Profile,
} from '../shared/coordination.js';
import { useApiClient } from './ApiContext.js';
import { CopyButton } from './CopyButton.js';
type Candidate = { thread: string; title: string; profile?: Profile; issue?: string };

export function EnrollmentButton({ machine }: { machine?: string }) {
  const client = useApiClient();
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const available = client.isAvailable();
  useLayoutEffect(() => {
    if (!open) return;
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, [open]);
  function close() {
    dialog.current?.close();
    setOpen(false);
  }

  return (
    <>
      <button
        className={machine ? undefined : 'browse-button'}
        aria-haspopup="dialog"
        disabled={!available}
        onClick={() => setOpen(true)}
      >
        {machine ? `Manage enrollment on ${machine}` : 'Manage enrollment'}
      </button>
      {open &&
        createPortal(
          <dialog
            ref={dialog}
            aria-labelledby={title}
            className="task-dialog run-dialog enrollment-dialog"
            onCancel={(event) => {
              event.preventDefault();
              close();
            }}
          >
            <div className="detail-shell">
              <header className="detail-header">
                <div className="detail-top">
                  <h2 id={title}>Conversation enrollment</h2>
                  <button className="icon-button" aria-label="Close enrollment" onClick={close}>
                    ✕
                  </button>
                </div>
                <p>{client.connectionLabel}</p>
              </header>
              <div className="detail-body">
                {available ? (
                  <CoordinationPanel showHeading={false} />
                ) : (
                  <p className="warning">Reconnect to this PC to manage enrollment.</p>
                )}
              </div>
            </div>
          </dialog>,
          document.body,
        )}
    </>
  );
}

export function CoordinationPanel({ showHeading = true }: { showHeading?: boolean }) {
  const { api } = useApiClient();
  const [view, setView] = useState<GroupView | null>(null),
    [candidates, setCandidates] = useState<Candidate[]>([]);
  const [search, setSearch] = useState(''),
    [more, setMore] = useState(false);
  const [roles, setRoles] = useState<Record<string, Participant['role'] | ''>>({}),
    [exclusive, setExclusive] = useState(false);
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const refresh = useCallback(
    async (signal: AbortSignal) => {
      const next = await api<GroupView>('/api/coordination', { signal });
      if (!signal.aborted) setView(next);
      if (!next.group) {
        const result = await api<{ candidates: Candidate[]; more: boolean }>(
          '/api/coordination/candidates?search=' + encodeURIComponent(search),
          { signal },
        );
        if (!signal.aborted) {
          setCandidates(result.candidates);
          setMore(result.more);
        }
      }
    },
    [api, search],
  );
  useEffect(() => {
    const abort = new AbortController();
    const load = () =>
      refresh(abort.signal).catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      });
    void load();
    const timer = setInterval(load, 4500);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [refresh]);
  async function send(path: string, body: unknown) {
    setError('');
    setBusy(true);
    try {
      setView(
        await api<GroupView>('/api/coordination/' + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const manage = (op: string, execution?: string) =>
    send('manage', { op, group: view?.group, execution });
  const participants = Object.entries(roles).flatMap(([thread, role]) =>
    role ? [{ thread, role }] : [],
  );
  return (
    <article className="info-card coordination-panel">
      {showHeading && <h2>Conversation coordination</h2>}
      {error && (
        <p className="warning" role="alert">
          {error}
        </p>
      )}
      {view?.issue && <p role="alert">{view.issue}</p>}
      {!view ? (
        <p>Loading group…</p>
      ) : !view.group ? (
        <>
          <p>
            Select one coordinator and at least one worker or integration conversation. Threads need
            a recorded dashboard run with known settings on this machine.
          </p>
          <label>
            Find a conversation{' '}
            <input
              type="search"
              value={search}
              maxLength={200}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Name or Codex thread ID"
            />
          </label>
          {more && <p>Showing the first 50 matches. Refine your search to see more.</p>}
          {candidates.map((c) => (
            <label key={c.thread}>
              {c.title} <code>{c.thread}</code>
              {c.issue ? (
                <small>{c.issue}</small>
              ) : (
                <small>
                  {c.profile?.cwd} · {c.profile?.model} ·{' '}
                  {c.profile?.bypass ? 'full access' : c.profile?.sandbox}
                  {c.profile?.reasoningEffort && ' · ' + c.profile.reasoningEffort + ' reasoning'}
                  {c.profile?.serviceTier && ' · ' + c.profile.serviceTier + ' tier'}
                  {c.profile?.skipGitRepoCheck && ' · Git directory check skipped'}
                </small>
              )}
              <select
                disabled={!!c.issue || busy}
                aria-label={'Coordination role for ' + c.thread}
                value={roles[c.thread] ?? ''}
                onChange={(e) =>
                  setRoles({ ...roles, [c.thread]: e.target.value as Participant['role'] | '' })
                }
              >
                <option value="">Unenrolled</option>
                <option value="coordinator">Coordinator</option>
                <option value="worker">Worker</option>
                <option value="integration">Integration</option>
              </select>
            </label>
          ))}
          {participants.length > 0 && (
            <p>Selected: {participants.map((p) => p.role + ' ' + p.thread).join(' · ')}</p>
          )}
          <label>
            <input
              type="checkbox"
              checked={exclusive}
              onChange={(e) => setExclusive(e.target.checked)}
            />{' '}
            I have closed independent Codex terminals on these threads and will use this service or
            its collector for their runs.
          </label>
          <button
            disabled={
              busy ||
              !exclusive ||
              participants.length < 2 ||
              participants.filter((p) => p.role === 'coordinator').length !== 1
            }
            onClick={() => void send('enroll', { exclusive, participants })}
          >
            Enroll selected conversations
          </button>
        </>
      ) : (
        <>
          <p>
            Group <code>{view.group}</code> · {view.machine} · Dispatch{' '}
            {view.issue ? 'held' : view.paused ? 'paused' : 'enabled'}
          </p>
          <p>
            Pausing preserves queued work. Running turns continue and can be stopped in their task
            details.
          </p>
          <button disabled={busy} onClick={() => void manage(view.paused ? 'resume' : 'pause')}>
            {view.paused ? 'Resume dispatch' : 'Pause dispatch'}
          </button>{' '}
          <button
            disabled={busy}
            onClick={() => {
              if (
                window.confirm(
                  'Revoke all participant credentials and retire this group? Its pending messages will no longer dispatch.',
                )
              )
                void manage('revoke');
            }}
          >
            Revoke group
          </button>
          {view.participants.map((p) => (
            <div key={p.thread}>
              <strong>{p.role}</strong> <code>{p.thread}</code>
              {p.control && <small>Running</small>}
              {p.latestAssignment && (
                <small>
                  Latest assignment · {p.latestAssignment.task} r{p.latestAssignment.revision} ·{' '}
                  {p.latestAssignment.state}
                  {p.latestAssignment.accepted === 1 && ' · Accepted by coordinator'}
                </small>
              )}
              {p.latestReport && (
                <small>
                  Latest worker report · {p.latestReport.task} r{p.latestReport.revision} ·{' '}
                  {p.latestReport.status}
                </small>
              )}
              {p.hold && (
                <p>
                  Unknown execution <code>{p.hold}</code>{' '}
                  <button
                    disabled={busy}
                    onClick={() => {
                      if (
                        window.confirm(
                          'Have you checked the original machine and confirmed the old turn is no longer running? This releases later messages and retains the unknown outcome.',
                        )
                      )
                        void manage('release', p.hold);
                    }}
                  >
                    Release after inspection
                  </button>
                </p>
              )}
            </div>
          ))}
          <CopyButton
            text={coordinatorSetup(view)}
            label="Copy session A setup"
            caption="Copy session A setup"
          />
          <details>
            <summary>Session A setup</summary>
            <pre>{coordinatorSetup(view)}</pre>
          </details>
          <h3>Recent assignments and returns</h3>
          {view.messages.length === 0 && <p>No assignments submitted.</p>}
          <ul>
            {view.messages.map((m) => (
              <li key={m.seq}>
                <strong>
                  {m.task} · r{m.revision}
                </strong>{' '}
                ·{' '}
                {m.kind === 'report'
                  ? 'Report received'
                  : m.kind === 'outcome'
                    ? 'Execution notice'
                    : 'Assignment'}{' '}
                · {m.kind === 'assignment' ? 'Worker execution' : 'Delivery to coordinator'}{' '}
                {m.state}
                {m.kind === 'report' && ' · ' + JSON.parse(m.payload).status}
                {m.accepted === 1 && ' · Accepted by coordinator'}
                <details>
                  <summary>Details</summary>
                  <p>
                    From {m.sender} to {m.recipient}
                  </p>
                  <pre>{m.payload}</pre>
                  {m.detail && <p>{m.detail}</p>}
                </details>
              </li>
            ))}
          </ul>
        </>
      )}
    </article>
  );
}
