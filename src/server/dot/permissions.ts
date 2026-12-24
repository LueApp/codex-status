import { profileSettings } from '../../collector/dot-models.js';
import type { DatabaseSync } from 'node:sqlite';
import type {
  PermissionDecision,
  PermissionInfo,
  Profile,
  SessionPermission,
} from '../../shared/coordination.js';
import { digest, DotError, type DotInput, type Grant } from './binding.js';

type Member = { thread: string; role: string; profile: string };
type Proposal = Extract<DotInput, { op: 'permission' }>;
type Row = {
  seq: number;
  session: string;
  key: string;
  version: number;
  permission: SessionPermission;
  state: 'pending' | 'approved' | 'rejected';
};

// The immutable enrollment, exact grant, and role define a session reference. No native
// thread IDs, paths or participant credentials are returned to the tunnel.
export function sessionReference(b: Grant, m: Member) {
  return 's-' + digest(JSON.stringify([b.id, b.group, m.thread, m.role, m.profile])).slice(0, 24);
}
function members(db: DatabaseSync, b: Grant) {
  return db
    .prepare(
      'SELECT thread,role,profile FROM coord_members WHERE gid=? AND hash IS NOT NULL ORDER BY rowid',
    )
    .all(b.group) as Member[];
}
export function findSession(db: DatabaseSync, b: Grant, session: string) {
  const selected = members(db, b).filter((m) => sessionReference(b, m) === session);
  if (selected.length !== 1) throw new DotError('Session unavailable. Refresh project sessions.');
  return selected[0];
}
export function effective(p: Profile, permission: SessionPermission): Profile {
  return {
    ...p,
    bypass: permission === 'full-access',
    sandbox: permission === 'read-only' ? 'read-only' : 'workspace-write',
  };
}
export function permissionInfo(db: DatabaseSync, b: Grant, m: Member): PermissionInfo {
  const session = sessionReference(b, m);
  const approved = db
    .prepare(
      "SELECT seq,permission FROM coord_dot_permissions WHERE gid=? AND session=? AND state='approved' ORDER BY seq DESC LIMIT 1",
    )
    .get(b.group, session) as Row | undefined;
  const pending = db
    .prepare(
      "SELECT seq,key,permission FROM coord_dot_permissions WHERE gid=? AND session=? AND state='pending'",
    )
    .get(b.group, session) as PermissionInfo['pending'];
  const p: Profile = JSON.parse(m.profile);
  return {
    session,
    version: approved?.seq ?? 0,
    permission: approved?.permission ?? (p.bypass ? 'full-access' : p.sandbox),
    pending,
  };
}
export function sessionList(db: DatabaseSync, b: Grant) {
  return members(db, b).map((m) => {
    const last = db
      .prepare(
        "SELECT task,revision FROM coord_messages WHERE gid=? AND kind='assignment' AND recipient=? ORDER BY seq DESC LIMIT 1",
      )
      .get(b.group, m.thread);
    const p: Profile = JSON.parse(m.profile);
    return {
      role: m.role,
      profile: profileSettings(p),
      ...permissionInfo(db, b, m),
      latestAssignment: last,
    };
  });
}
export function permissionReceipt(
  db: DatabaseSync,
  b: Grant,
  input: Proposal | Extract<DotInput, { op: 'request' | 'submit' }>,
) {
  const row = db
    .prepare(
      'SELECT seq,session,key,version,permission,state FROM coord_dot_permissions WHERE gid=? AND grantId=? AND key=?',
    )
    .get(b.group, b.id, input.key) as Row | undefined;
  if (!row) return;
  if (
    input.op === 'submit' ||
    (input.op === 'permission' &&
      (row.session !== input.session ||
        row.version !== input.version ||
        row.permission !== input.permission))
  )
    throw new DotError('This request key already has different input.');
  return { project: b.project, ...row };
}
export function propose(db: DatabaseSync, b: Grant, p: Proposal) {
  if (b.mode !== 'review')
    throw new DotError('Permission requests require a reviewed connection.', 403);
  const m = findSession(db, b, p.session);
  const info = permissionInfo(db, b, m);
  if (info.pending || info.version !== p.version || info.permission === p.permission)
    throw new DotError(
      'Session permissions are unchanged, stale or awaiting review. Refresh project sessions.',
    );
  db.prepare(
    "INSERT INTO coord_dot_permissions(gid,grantId,thread,session,key,version,permission,state,requested) VALUES(?,?,?,?,?,?,?,'pending',?)",
  ).run(b.group, b.id, m.thread, p.session, p.key, p.version, p.permission, Date.now());
  return permissionReceipt(db, b, p);
}

// Only called from the operator route, inside the same write transaction as the idle checks.
export function decidePermission(
  db: DatabaseSync,
  b: Grant,
  d: PermissionDecision,
  check: (thread: string, profile: Profile) => void,
) {
  const m = findSession(db, b, d.session);
  const info = permissionInfo(db, b, m);
  if (
    d.version !== info.version ||
    info.pending?.seq !== d.proposal ||
    (info.pending && info.pending.permission !== d.permission) ||
    info.permission === d.permission
  )
    throw new DotError('Permission selection changed. Refresh the group.');
  if (d.action !== 'reject') check(m.thread, effective(JSON.parse(m.profile), d.permission));
  const now = Date.now();
  if (d.action === 'set') {
    db.prepare(
      "INSERT INTO coord_dot_permissions(gid,grantId,thread,session,version,permission,state,requested,decided) VALUES(?,?,?,?,?,?,'approved',?,?)",
    ).run(b.group, b.id, m.thread, d.session, d.version, d.permission, now, now);
  } else {
    const updated = db
      .prepare(
        "UPDATE coord_dot_permissions SET state=?,decided=? WHERE gid=? AND grantId=? AND session=? AND seq=? AND state='pending'",
      )
      .run(
        d.action === 'approve' ? 'approved' : 'rejected',
        now,
        b.group,
        b.id,
        d.session,
        d.proposal!,
      );
    if (!updated.changes) throw new DotError('Permission request changed. Refresh the group.');
  }
}
