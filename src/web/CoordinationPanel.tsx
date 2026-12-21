import { NativeWorkers } from './NativeWorkers.js';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  coordinatorSetup,
  maxParticipants,
  type GroupView,
  type PermissionInfo,
  type PermissionDecision,
  type SessionPermission,
  type MemberInfo,
  type Participant,
  type Profile,
} from '../shared/coordination.js';
import { useApiClient } from './ApiContext.js';
import { CopyButton } from './CopyButton.js';
type Candidate = { thread: string; title: string; profile?: Profile; issue?: string };

type OpenSession = { thread: string; title: string };

export function EnrollmentButton({
  machine,
  session,
}: {
  machine?: string;
  session?: OpenSession;
}) {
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
        {session
          ? 'Configure enrollment'
          : machine
            ? `Manage enrollment on ${machine}`
            : 'Manage enrollment'}
      </button>
      {open &&
        createPortal(
          <dialog
            ref={dialog}
            aria-labelledby={title}
            className="task-dialog run-dialog enrollment-dialog"
            onCancel={(event) => {
              event.preventDefault();
              event.stopPropagation();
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
                <p>
                  {session && (
                    <>
                      <strong>{session.title}</strong> ·{' '}
                    </>
                  )}
                  {client.connectionLabel}
                </p>
              </header>
              <div className="detail-body">
                {available ? (
                  <CoordinationPanel showHeading={false} session={session} />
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

// A slow poll must not overwrite a newer enrollment or group-management receipt.
function useCoordinationRead<T>(path: string) {
  const { api } = useApiClient();
  const [result, setResult] = useState<{ path: string; data: T }>();
  const [error, setError] = useState('');
  const generation = useRef(0);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      const before = generation.current;
      try {
        const next = await api<T>(path, { signal: abort.signal });
        if (!abort.signal.aborted && before === generation.current) {
          setResult({ path, data: next });
          setError('');
        }
      } catch (cause) {
        if (!abort.signal.aborted && before === generation.current)
          setError((cause as Error).message);
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(load, 4500);
      }
    }
    void load();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [api, path]);
  function replace(next: T) {
    generation.current++;
    setResult({ path, data: next });
    setError('');
  }
  return { data: result?.path === path ? result.data : undefined, error, replace };
}

function EnrollmentForm({
  view,
  session,
  onEnrolled,
}: {
  view: GroupView;
  session?: OpenSession;
  onEnrolled: (next: GroupView) => void;
}) {
  const { api } = useApiClient();
  const [search, setSearch] = useState('');
  const query = new URLSearchParams(session ? { thread: session.thread } : { search });
  if (view.groups) query.set('available', '1');
  const { data: page, error: loadError } = useCoordinationRead<{
    candidates: Candidate[];
    more: boolean;
  }>('/api/coordination/candidates?' + query);
  const [roles, setRoles] = useState<Record<string, Participant['role'] | ''>>(() =>
    session ? { [session.thread]: view.group ? 'worker' : 'coordinator' } : {},
  );
  const [exclusive, setExclusive] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const enrolled = new Set(view.participants.map((p) => p.thread));
  const candidates = page?.candidates.filter(
    (p) => !enrolled.has(p.thread) && (!session || p.thread === session.thread),
  );
  const participants = Object.entries(roles).flatMap(([thread, role]) =>
    role && !enrolled.has(thread) ? [{ thread, role }] : [],
  );
  const validRoles =
    !!view.group ||
    (participants.filter((p) => p.role === 'coordinator').length === 1 &&
      (view.supportsMemberAddition || participants.length >= 2));
  const allowed =
    validRoles &&
    participants.length > 0 &&
    participants.length + enrolled.size <= maxParticipants &&
    (!session || candidates?.some((p) => !!p.profile && !p.issue));
  async function submit() {
    setBusy(true);
    setError('');
    try {
      const next = await api<GroupView>('/api/coordination/enroll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ group: view.group ?? undefined, exclusive, participants }),
      });
      onEnrolled(next);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="enrollment-form">
      <p>
        {view.group ? (
          <>
            Add a worker or integration session to coordinator <code>{view.coordinator}</code>.
          </>
        ) : session ? (
          'Set this session as coordinator. You can add feature sessions later.'
        ) : view.supportsMemberAddition ? (
          'Choose one coordinator. Add workers or an integration session now or later.'
        ) : (
          'Choose one coordinator and at least one worker or integration session.'
        )}
      </p>
      {!session && (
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
      )}
      {loadError && (
        <p className="warning" role="alert">
          {loadError}
        </p>
      )}
      {!page && !loadError && <p>Loading conversations…</p>}
      {page?.more && !session && (
        <p>Showing the first 50 matches. Refine your search to see more.</p>
      )}
      {candidates?.length === 0 && (
        <p>
          {session
            ? 'Needs setup. Resume this session from the dashboard on its original machine and let the collector synchronize.'
            : 'No unenrolled conversations match.'}
        </p>
      )}
      {candidates?.map((c) => (
        <div key={c.thread}>
          <strong>{c.title}</strong> <code>{c.thread}</code>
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
          {(!session || view.group) && (
            <select
              disabled={!!c.issue || busy}
              aria-label={'Coordination role for ' + c.thread}
              value={roles[c.thread] ?? ''}
              onChange={(e) =>
                setRoles({ ...roles, [c.thread]: e.target.value as Participant['role'] | '' })
              }
            >
              {!session && <option value="">Unenrolled</option>}
              {!view.group && <option value="coordinator">Coordinator</option>}
              <option value="worker">Worker</option>
              <option value="integration">Integration</option>
            </select>
          )}
        </div>
      ))}
      {!session && participants.length > 0 && (
        <p>Selected: {participants.map((p) => p.role + ' ' + p.thread).join(' · ')}</p>
      )}
      <label>
        <input
          type="checkbox"
          checked={exclusive}
          onChange={(e) => setExclusive(e.target.checked)}
        />{' '}
        I have closed independent Codex terminals on these threads and will use this service or its
        collector for their runs.
      </label>
      {error && (
        <p className="warning" role="alert">
          {error}
        </p>
      )}
      <button
        className="browse-button"
        disabled={busy || !exclusive || !allowed || !!loadError}
        onClick={() => void submit()}
      >
        {session
          ? view.group
            ? 'Add this session'
            : 'Set as coordinator'
          : view.group
            ? 'Add selected conversations'
            : 'Enroll selected conversations'}
      </button>
    </div>
  );
}

const permissionLabels: Record<SessionPermission, string> = {
  'read-only': 'Read only',
  'workspace-write': 'Project write access',
  'full-access': 'Full access (no sandbox)',
};

function SessionPermissions({
  member,
  info,
  busy,
  change,
}: {
  member: MemberInfo;
  info: PermissionInfo;
  busy: boolean;
  change: (action: PermissionDecision['action'], permission: SessionPermission) => void;
}) {
  const [choice, setChoice] = useState(info.permission);
  const local = useApiClient().isLocalConnection();
  const { pending } = info;
  const title = member.role + ' · ' + info.session;
  function confirm(action: PermissionDecision['action']) {
    const permission = pending?.permission ?? choice;
    const warning =
      permission === 'full-access'
        ? '\nThis disables sandbox and command approvals. The session can access files and credentials outside this project.'
        : '';
    if (
      action === 'reject' ||
      window.confirm(
        'Change future workflow turns for ' +
          title +
          ' in ' +
          member.profile.cwd +
          ' from ' +
          permissionLabels[info.permission] +
          ' to ' +
          permissionLabels[permission] +
          '?' +
          warning,
      )
    )
      change(action, permission);
  }
  return (
    <div
      className="workflow-permission"
      role="group"
      aria-label={'Workflow permissions for ' + title}
    >
      <small>
        <code>{info.session}</code> · {member.profile.cwd}
      </small>
      <div>
        Workflow access · <strong>{permissionLabels[info.permission]}</strong>
      </div>
      {pending && (
        <p>
          Dot request <code>{pending.key}</code> · {permissionLabels[pending.permission]}
        </p>
      )}
      {!local ? (
        <small>Open the local dashboard to change permissions.</small>
      ) : pending ? (
        <div>
          <button disabled={busy} onClick={() => confirm('approve')}>
            Approve permission
          </button>{' '}
          <button disabled={busy} onClick={() => confirm('reject')}>
            Decline permission
          </button>
        </div>
      ) : (
        <div>
          <select
            aria-label={'Permission for ' + title}
            value={choice}
            disabled={busy}
            onChange={(e) => setChoice(e.target.value as SessionPermission)}
          >
            {Object.entries(permissionLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>{' '}
          <button disabled={busy || choice === info.permission} onClick={() => confirm('set')}>
            Apply permission
          </button>
        </div>
      )}
      {(info.permission === 'full-access' || (pending?.permission ?? choice) === 'full-access') && (
        <small className="warning">
          Full access disables the sandbox and command approvals. Files outside this project are
          accessible.
        </small>
      )}
    </div>
  );
}

export function CoordinationPanel({
  showHeading = true,
  session,
}: {
  showHeading?: boolean;
  session?: OpenSession;
}) {
  const { api } = useApiClient();
  const [selection, setSelection] = useState('');
  const query = new URLSearchParams();
  if (selection) query.set('group', selection);
  if (session) query.set('thread', session.thread);
  const {
    data: view,
    error: readError,
    replace,
  } = useCoordinationRead<GroupView>(
    query.size ? '/api/coordination?' + query : '/api/coordination',
  );
  const currentSelection = useRef(selection);
  currentSelection.current = selection;
  useEffect(() => {
    // Keep this group selected when another operator adds or retires a group.
    if (!selection && view?.group && view.groups) setSelection(view.group);
  }, [selection, view?.group, view?.groups]);
  const [addingTo, setAddingTo] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  function updated(next: GroupView) {
    if (currentSelection.current !== selection) return;
    replace(next);
    setError('');
    setAddingTo(null);
    if (next.groups)
      setSelection((previous) => (previous === selection ? (next.group ?? 'new') : previous));
  }
  async function manage(op: string, execution?: string) {
    setError('');
    setBusy(true);
    try {
      updated(
        await api<GroupView>('/api/coordination/manage', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ op, group: view?.group, execution }),
        }),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function permissionChange(
    info: PermissionInfo,
    action: PermissionDecision['action'],
    permission: SessionPermission,
  ) {
    if (!view?.group) return;
    setBusy(true);
    setError('');
    try {
      updated(
        await api<GroupView>('/api/coordination/dot-permission', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            group: view.group,
            session: info.session,
            version: info.version,
            permission,
            action,
            proposal: info.pending?.seq,
          } satisfies PermissionDecision),
        }),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function decide(seq: number, action: 'approve' | 'reject') {
    if (!view?.group) return;
    setError('');
    setBusy(true);
    try {
      updated(
        await api<GroupView>('/api/coordination/dot-decision', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ group: view.group, seq, action }),
        }),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const member = session && view?.participants.find((p) => p.thread === session.thread);
  const coordinator = view?.participants.find((p) => p.role === 'coordinator');
  const writable = (p: MemberInfo) => p.profile.bypass || p.profile.sandbox !== 'read-only';
  const hasOtherWriter =
    coordinator &&
    writable(coordinator) &&
    view?.participants.some((p) => p.thread !== coordinator.thread && writable(p));
  async function workspace(action: 'claim' | 'release' | 'return') {
    if (!view || !coordinator) return;
    const cwd = view.coordinatorWorkspace ?? coordinator.profile.cwd;
    if (
      action === 'return' &&
      !window.confirm(
        'Return this workspace to the coordinator? Queued work can resume. Check that independent writers have stopped.',
      )
    )
      return;
    if (
      action === 'claim' &&
      !window.confirm(
        `Give the coordinator exclusive writable use of ${cwd}? Replies will default to its enrolled permissions. Other enrolled writers using this workspace will wait.`,
      )
    )
      return;
    setBusy(true);
    setError('');
    try {
      updated(
        await api<GroupView>('/api/coordination/workspace', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            group: view.group,
            coordinator: coordinator.thread,
            cwd,
            action,
            execution: view.workspaceGuest?.execution,
          }),
        }),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="info-card coordination-panel">
      {showHeading && <h2>Conversation coordination</h2>}
      {(error || readError) && (
        <p className="warning" role="alert">
          {error || readError}
        </p>
      )}
      {view?.issue && <p role="alert">{view.issue}</p>}
      {view?.group && !view.groups && view.supportsMemberAddition && (
        <p>Update this service to 0.19.0 or later to create additional groups.</p>
      )}
      {!!view?.groups?.length && !member && (
        <label>
          Coordination group{' '}
          <select
            aria-label="Coordination group"
            disabled={busy}
            value={view.group ?? (selection === 'new' ? 'new' : '')}
            onChange={(event) => {
              setSelection(event.target.value);
              setAddingTo(null);
              setError('');
            }}
          >
            <option value="" disabled>
              Choose a group
            </option>
            <option value="new">Create a new group</option>
            {view.groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.title === g.coordinator ? g.coordinator : g.title + ' · ' + g.coordinator}
              </option>
            ))}
          </select>
        </label>
      )}
      {!view ? (
        <p>Loading group…</p>
      ) : session && !view.supportsMemberAddition ? (
        <p>
          Update this service to 0.18.0 or later to configure enrollment from an opened session.
        </p>
      ) : !view.group && !!view.groups?.length && selection !== 'new' ? (
        <p>Choose the coordinator to join or create a new group with its own coordinator.</p>
      ) : !view.group ? (
        <EnrollmentForm
          key={session?.thread ?? 'new'}
          view={view}
          session={session}
          onEnrolled={updated}
        />
      ) : (
        <>
          <p>
            Group <code>{view.group}</code> · {view.machine} · Dispatch{' '}
            {view.issue ? 'held' : view.paused ? 'paused' : 'enabled'}
          </p>
          {view.dot && (
            <section aria-label="Dot requests">
              <h3>Dot · {view.dot.project ?? 'Disconnected'}</h3>
              <p>
                {view.dot.mode === 'direct'
                  ? 'Direct dispatch enabled'
                  : view.dot.mode === 'review'
                    ? 'Review requests before dispatch'
                    : 'Reconnect before approving work'}
              </p>
              {view.dot.permissions && (
                <small>
                  Change access under Enrolled participants. Each approved choice applies to future
                  automatic turns in this group while this connection is configured. Manual runs and
                  creation profiles keep their own settings.
                </small>
              )}
              {view.dot.permissions &&
                Object.values(view.dot.permissions).some((i) => i.permission === 'full-access') && (
                  <p className="warning">
                    This group includes sessions with full access. They can read or change files
                    outside this project.
                  </p>
                )}
              {view.dot.requests.length > 0 && (
                <p>
                  Coordinator folder <code>{coordinator?.profile.cwd}</code> ·{' '}
                  {coordinator && view.dot.permissions?.[coordinator.thread]
                    ? permissionLabels[view.dot.permissions[coordinator.thread].permission]
                    : coordinator?.profile.bypass
                      ? 'Full bypass. The coordinator can access files outside this project.'
                      : 'Project write access'}
                </p>
              )}
              {view.dot.requests.map((r) => (
                <div key={r.seq}>
                  <strong>{r.key}</strong> ·{' '}
                  {r.state === 'approval' ? 'Awaiting approval' : 'Queued'}
                  <pre dir="auto">{r.brief}</pre>
                  {r.state === 'approval' && (
                    <button
                      disabled={busy || !view.dot?.mode}
                      onClick={() => {
                        if (
                          window.confirm(
                            'Send this exact brief to the enrolled coordinator using its saved permissions?',
                          )
                        )
                          void decide(r.seq, 'approve');
                      }}
                    >
                      Approve and queue
                    </button>
                  )}{' '}
                  <button disabled={busy} onClick={() => void decide(r.seq, 'reject')}>
                    Decline request
                  </button>
                </div>
              ))}
            </section>
          )}
          {member && (
            <p>
              This session is enrolled as <strong>{member.role}</strong>.
            </p>
          )}
          {view.coordinator && (
            <NativeWorkers collector={view.collector} parent={view.coordinator} />
          )}
          {view.supportsMemberAddition &&
            !view.issue &&
            (view.participants.length >= maxParticipants ? (
              <p>The group has reached its {maxParticipants}-participant limit.</p>
            ) : session && !member ? (
              <EnrollmentForm
                key={view.group + session.thread}
                view={view}
                session={session}
                onEnrolled={updated}
              />
            ) : (
              <>
                <button
                  className="browse-button"
                  aria-expanded={addingTo === view.group}
                  onClick={() => setAddingTo(addingTo === view.group ? null : view.group)}
                >
                  {addingTo === view.group ? 'Close participant selection' : 'Add conversations'}
                </button>
                {addingTo === view.group && (
                  <EnrollmentForm key={view.group} view={view} onEnrolled={updated} />
                )}
              </>
            ))}
          <p>
            Pausing preserves queued work. Running turns continue and can be stopped in their task
            details.
          </p>
          <button disabled={busy} onClick={() => void manage(view.paused ? 'resume' : 'pause')}>
            {view.paused ? 'Resume dispatch' : 'Pause dispatch'}
          </button>{' '}
          {view.coordinatorWorkspace !== undefined &&
            (hasOtherWriter || view.coordinatorWorkspace) &&
            !view.issue &&
            (view.workspaceGuest ? (
              <p>
                Temporary session{' '}
                <code>{view.workspaceGuest.thread ?? view.workspaceGuest.execution}</code> owns{' '}
                <code>{view.coordinatorWorkspace}</code>. Enrolled writers here wait.{' '}
                {view.workspaceGuest.hold ? (
                  <>
                    Unconfirmed run <code>{view.workspaceGuest.hold}</code>{' '}
                    <button
                      disabled={busy}
                      onClick={() => {
                        if (
                          window.confirm(
                            'Have you verified on the original machine that the temporary run is no longer active? Its outcome will remain unknown.',
                          )
                        )
                          void manage('release', view.workspaceGuest?.hold);
                      }}
                    >
                      Release after inspection
                    </button>
                  </>
                ) : (
                  <button disabled={busy} onClick={() => void workspace('return')}>
                    Return workspace to coordinator
                  </button>
                )}
              </p>
            ) : (
              <p>
                {view.coordinatorWorkspace && (
                  <>
                    Coordinator owns <code>{view.coordinatorWorkspace}</code>. Other writable turns
                    in this workspace wait.{' '}
                    {view.workspaceGuest === null &&
                      'For one independent writer, choose the temporary handoff in + New task.'}{' '}
                  </>
                )}
                <button
                  disabled={busy}
                  onClick={() => void workspace(view.coordinatorWorkspace ? 'release' : 'claim')}
                >
                  {view.coordinatorWorkspace
                    ? 'Release workspace handoff'
                    : 'Hand shared workspace to coordinator'}
                </button>
              </p>
            ))}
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
          <h4>Enrolled participants</h4>
          {view.participants.map((p) => (
            <div key={p.thread}>
              <strong>{p.role}</strong> <code>{p.thread}</code>{' '}
              <CopyButton text={p.thread} label={'Copy ' + p.role + ' native thread ID'} />
              {view.dot?.permissions?.[p.thread] && (
                <SessionPermissions
                  key={
                    view.dot.permissions[p.thread].session +
                    '-' +
                    view.dot.permissions[p.thread].version +
                    '-' +
                    view.dot.permissions[p.thread].pending?.seq
                  }
                  member={p}
                  info={view.dot.permissions[p.thread]}
                  busy={busy}
                  change={(action, permission) =>
                    void permissionChange(view.dot!.permissions![p.thread], action, permission)
                  }
                />
              )}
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
          {view.profiles && (
            <details>
              <summary>Approved creation profiles ({view.profiles.length})</summary>
              {!view.profiles.length && (
                <p>
                  Configure a role profile and prepared directory root on this machine to enable
                  creation.
                </p>
              )}
              {view.profiles.map((p) => (
                <p key={p.ref}>
                  <code>{p.ref}</code> · {p.role} · {p.model} · {p.sandbox} · {p.root}
                </p>
              ))}
            </details>
          )}
          {!!view.creations?.length && (
            <details open>
              <summary>Recent session creations</summary>
              {view.creations.map((c) => (
                <p key={c.key}>
                  <code>{c.key}</code> · {c.task} r{c.revision} · {c.state} ·{' '}
                  {c.thread ? (
                    <>
                      <code>{c.thread}</code>{' '}
                      <CopyButton text={c.thread} label="Copy created native thread ID" />
                    </>
                  ) : (
                    'Native ID unavailable'
                  )}
                </p>
              ))}
            </details>
          )}
          {!!view.recentUsage?.length && (
            <details>
              <summary>Usage by execution</summary>
              {view.recentUsage.map((r) => (
                <p key={r.execution}>
                  <code>{r.execution}</code> · {r.role} · {r.mode} · {r.tasks} · {r.wakeups} review
                  wake-ups
                  <small>
                    {r.usage ? (
                      <>
                        Measured {new Date(r.usage.measuredAt).toLocaleString()} · input{' '}
                        {r.usage.counters.inputTokens ?? 'unknown'} (cached{' '}
                        {r.usage.counters.cachedInputTokens ?? 'unknown'}) · output{' '}
                        {r.usage.counters.outputTokens ?? 'unknown'} (reasoning{' '}
                        {r.usage.counters.reasoningOutputTokens ?? 'unknown'}) · total{' '}
                        {r.usage.counters.totalTokens ?? 'unknown'}
                      </>
                    ) : (
                      'Execution token counts unavailable'
                    )}
                  </small>
                </p>
              ))}
            </details>
          )}
          <h3>Recent assignments and returns</h3>
          {view.messages.length === 0 && <p>No assignments submitted.</p>}
          <ul>
            {view.messages.map((m) => (
              <li key={m.seq}>
                <strong>
                  {m.task} · r{m.revision}
                </strong>{' '}
                ·{' '}
                {m.kind === 'dot'
                  ? 'Dot request'
                  : m.kind === 'dot-result'
                    ? 'Coordinator result'
                    : m.kind === 'compaction'
                      ? 'Native compaction'
                      : m.kind === 'report'
                        ? 'Report received'
                        : m.kind === 'outcome'
                          ? 'Execution notice'
                          : 'Assignment'}{' '}
                ·{' '}
                {m.kind === 'dot-result'
                  ? 'Update for Dot'
                  : m.kind === 'compaction'
                    ? 'Session maintenance'
                    : m.kind === 'assignment'
                      ? 'Worker execution'
                      : 'Delivery to coordinator'}{' '}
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
