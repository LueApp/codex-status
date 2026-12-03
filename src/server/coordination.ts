import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { memberDirectory } from '../collector/coordination-helper.js';
import { resumeMetadata } from '../collector/exec-runner.js';
import { Spool } from '../collector/spool.js';
import { workingDirectory, DirectoryError } from '../collector/working-directory.js';
import {
  executionSchema,
  type ExecutionRecord,
  type ExecutionRequest,
} from '../shared/execution.js';
import {
  enrollmentSchema,
  maxParticipants,
  profileSchema,
  shellWord,
  type AgentCommand,
  type GroupView,
  type MemberInfo,
  type MessageInfo,
  type Participant,
  type Profile,
} from '../shared/coordination.js';
import { reportDuration, type ReportTiming } from '../shared/time-remaining.js';
import type { Task } from '../shared/events.js';
import { Executions, ExecutionCapacityError, ExecutionSessionConflictError } from './execution.js';
import type { Store } from './store.js';

export class CoordinationError extends Error {
  constructor(
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}
const needs = (thread: string, why: string) =>
  new CoordinationError('Needs setup for ' + thread + '. ' + why);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
type Group = {
  id: string;
  coordinator: string;
  machine: string;
  collector: string;
  service: string;
  paused: number;
};
type Member = Participant & { gid: string; profile: string };
type OverviewMember = NonNullable<Task['coordination']> & { thread: string; paused: number };
type Message = MessageInfo & { gid: string; key: string; launch: string | null };
class Deferred extends Error {}
const helperPath = (spool: string, group: string, thread: string) =>
  join(memberDirectory(spool, thread), group, 'coordinate');
const inFlight = (s: string) => s === 'starting' || s === 'running';
function publicMessage({
  gid: _group,
  key: _key,
  launch: _input,
  ...message
}: Message): MessageInfo {
  return message;
}

export class Coordination {
  private db: DatabaseSync;
  private readonly timer: ReturnType<typeof setInterval>;
  private ticking?: Promise<void>;
  private closing = false;
  private spool?: Spool;
  constructor(
    private readonly store: Store,
    private runs: Executions,
  ) {
    this.db = store.db;
    this.db.exec(`
      BEGIN IMMEDIATE;
      CREATE INDEX IF NOT EXISTS executions_session ON executions(json_extract(json,'$.sessionId'));
      CREATE TABLE IF NOT EXISTS coord_groups(id TEXT PRIMARY KEY,coordinator TEXT NOT NULL,machine TEXT NOT NULL,collector TEXT NOT NULL,service TEXT NOT NULL,paused INTEGER NOT NULL DEFAULT 0,active INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS coord_members(gid TEXT NOT NULL,thread TEXT NOT NULL,role TEXT NOT NULL,profile TEXT NOT NULL,hash TEXT UNIQUE,PRIMARY KEY(gid,thread));
      CREATE UNIQUE INDEX IF NOT EXISTS coord_active_member ON coord_members(thread) WHERE hash IS NOT NULL;
      DROP INDEX IF EXISTS coord_active;
      CREATE TABLE IF NOT EXISTS coord_messages(seq INTEGER PRIMARY KEY,gid TEXT NOT NULL,key TEXT NOT NULL,kind TEXT NOT NULL,task TEXT NOT NULL,revision INTEGER NOT NULL,sender TEXT NOT NULL,recipient TEXT NOT NULL,returnTo TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'queued',execution TEXT,launch TEXT,detail TEXT,accepted INTEGER NOT NULL DEFAULT 0,UNIQUE(gid,key));
      CREATE INDEX IF NOT EXISTS coord_pending ON coord_messages(gid,recipient,state,seq);
      CREATE INDEX IF NOT EXISTS coord_unfinished ON coord_messages(gid,recipient,seq) WHERE state IN ('queued','starting','running');
      CREATE INDEX IF NOT EXISTS coord_assignments ON coord_messages(gid,task,revision,kind);
      CREATE TABLE IF NOT EXISTS coord_steers(gid TEXT NOT NULL,key TEXT NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,PRIMARY KEY(gid,key));
      CREATE TABLE IF NOT EXISTS coord_inspected(execution TEXT PRIMARY KEY);
      UPDATE coord_steers SET state='unknown' WHERE state='sending';
      COMMIT;
    `);
    this.timer = setInterval(
      () =>
        void this.tick().catch(() =>
          console.error(
            'Coordination scheduler unavailable. Check local storage and execution settings.',
          ),
        ),
      750,
    );
    this.timer.unref();
  }
  private get config() {
    return this.runs.config;
  }
  private transaction<T>(fn: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  private group(id: string) {
    return this.db.prepare('SELECT * FROM coord_groups WHERE active=1 AND id=?').get(id) as
      Group | undefined;
  }
  private membership(thread: string) {
    return this.db
      .prepare('SELECT gid,role FROM coord_members WHERE thread=? AND hash IS NOT NULL')
      .get(thread) as Pick<Member, 'gid' | 'role'> | undefined;
  }
  private owned(g: Group) {
    return (
      g.machine === this.config.machine &&
      g.collector === this.config.collectorId &&
      g.service === this.config.backendUrl
    );
  }
  private members(g: Group) {
    return this.db
      .prepare('SELECT gid,thread,role,profile FROM coord_members WHERE gid=? ORDER BY rowid')
      .all(g.id) as Member[];
  }
  private member(g: Group, id: string) {
    const member = this.members(g).find((p) => p.thread === id);
    if (!member) throw new CoordinationError('Recipient is not enrolled on this service.', 403);
    return member;
  }
  private execution(id: string) {
    const row = this.db.prepare('SELECT json FROM executions WHERE id=?').get(id);
    return row ? (JSON.parse(String(row.json)) as ExecutionRecord) : null;
  }
  private reservation(m: Message) {
    if (!m.execution) return null;
    const row = this.db.prepare('SELECT digest,json FROM executions WHERE id=?').get(m.execution);
    if (!row) return null;
    if (!m.launch || hash(m.launch) !== row.digest)
      throw new CoordinationError(
        'Execution request ID conflict. The reserved input differs from the recorded execution.',
      );
    return JSON.parse(String(row.json)) as ExecutionRecord;
  }
  private unknown(thread: string) {
    return (
      (this.db
        .prepare(
          `SELECT id FROM executions WHERE json_extract(json,'$.sessionId')=? AND json_extract(json,'$.status')='unknown'
      AND id NOT IN (SELECT execution FROM coord_inspected) LIMIT 1`,
        )
        .get(thread)?.id as string | undefined) || this.localRun(thread)?.uncertain
    );
  }
  private localSpool() {
    if (!existsSync(this.config.spoolPath)) return null;
    return (this.spool ??= new Spool(this.config.spoolPath));
  }
  private localRun(thread: string) {
    return this.localSpool()?.threadClaim(thread);
  }
  private profile(thread: string): Profile {
    const row = this.db
      .prepare(
        "SELECT json FROM executions WHERE json_extract(json,'$.sessionId')=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(thread);
    const record = row && (JSON.parse(String(row.json)) as ExecutionRecord);
    const claim = this.localRun(thread);
    if (!record?.taskId || !claim || claim.task !== record.taskId)
      throw needs(
        thread,
        'Use an ordinary dashboard resume on this machine with the intended settings, then synchronize the collector.',
      );
    const taskRow = this.db
      .prepare('SELECT json FROM tasks WHERE collector=? AND id=?')
      .get(this.config.collectorId, claim.task);
    const task: Task | undefined = taskRow && JSON.parse(String(taskRow.json));
    const local =
      task?.threadId === thread && !task.demo && task.machine === this.config.machine
        ? task
        : undefined;
    if (task && !local)
      throw needs(thread, 'The recorded task and local machine identity disagree.');
    const settings = this.runs.replySettings(thread);
    const result = profileSchema.safeParse({
      ...settings,
      cwd: record.cwd ?? local?.workingDirectory,
      model:
        record.model ??
        local?.modelSettings?.observed?.model ??
        local?.modelSettings?.requestedModel,
      reasoningEffort:
        record.reasoningEffort ??
        local?.modelSettings?.requestedReasoningEffort ??
        local?.modelSettings?.observed?.reasoningEffort ??
        undefined,
    });
    if (!result.success)
      throw needs(
        thread,
        'A recorded directory, model and permission settings are required. Select them on an ordinary dashboard resume.',
      );
    return result.data;
  }
  candidates(search: string, exactThread?: string, availableOnly = false) {
    const rows = this.db
      .prepare(
        `WITH candidates AS (
      SELECT id thread,json_extract(json,'$.title') title,json_extract(json,'$.updatedAt') seen FROM sessions WHERE collector=?
      UNION ALL SELECT json_extract(json,'$.threadId'),json_extract(json,'$.title'),created FROM tasks WHERE collector=? AND json_extract(json,'$.demo')=0
      UNION ALL SELECT json_extract(json,'$.sessionId'),NULL,json_extract(json,'$.createdAt') FROM executions
    ) SELECT thread,coalesce(n.name,max(title),thread) title FROM candidates c
      LEFT JOIN session_names n ON n.collector=? AND n.id=c.thread WHERE thread IS NOT NULL AND (? IS NULL OR c.thread=?)
      AND (?=0 OR NOT EXISTS (SELECT 1 FROM coord_members m WHERE m.thread=c.thread AND m.hash IS NOT NULL))
      GROUP BY thread HAVING instr(lower(thread||' '||coalesce(n.name,max(title),'')),lower(?))>0 ORDER BY max(seen) DESC LIMIT 51`,
      )
      .all(
        this.config.collectorId,
        this.config.collectorId,
        this.config.collectorId,
        exactThread ?? null,
        exactThread ?? null,
        Number(availableOnly),
        search,
      );
    return {
      more: rows.length > 50,
      candidates: rows.slice(0, 50).map((row) => {
        const thread = String(row.thread),
          title = String(row.title);
        try {
          return { thread, title, profile: this.profile(z.uuid().parse(thread)) };
        } catch (e) {
          if (!(e instanceof CoordinationError || e instanceof z.ZodError)) throw e;
          return {
            thread,
            title,
            issue:
              e instanceof CoordinationError
                ? e.message
                : 'Needs setup. This entry has no resumable native UUID.',
          };
        }
      }),
    };
  }
  private newMembers(group: string | undefined, participants: Participant[]) {
    const active = group ? this.group(group) : undefined;
    if (group && !active)
      throw new CoordinationError('The selected group has changed. Review its current enrollment.');
    if (active && !this.owned(active))
      throw new CoordinationError('Open the group on its original service and collector.');
    const current = active ? this.members(active) : [];
    const additions = participants.filter(({ thread, role }) => {
      const member = this.membership(thread);
      if (member && member.gid !== group)
        throw new CoordinationError('This session already belongs to another active group.');
      if (member && member.role !== role)
        throw new CoordinationError('This session is already enrolled as ' + member.role + '.');
      return !member;
    });
    if (current.length + additions.length > maxParticipants)
      throw new CoordinationError(
        `A coordination group supports up to ${maxParticipants} participants.`,
      );
    return additions;
  }
  async enroll(input: z.infer<typeof enrollmentSchema>) {
    const { group, participants } = input;
    const gid = group ?? randomUUID();
    const profiles = new Map<string, Profile>();
    for (const { thread } of this.newMembers(group, participants)) {
      const profile = this.profile(thread);
      try {
        await resumeMetadata(thread, this.config.spoolPath);
        profile.cwd = await workingDirectory(profile.cwd);
      } catch {
        throw needs(
          thread,
          'Codex must resolve this exact native thread and its recorded working directory.',
        );
      }
      profiles.set(thread, profile);
    }
    const written: string[] = [];
    try {
      this.transaction(() => {
        // Metadata reads yield. Check the expected group, membership and limit again under the write lock.
        const additions = this.newMembers(group, participants);
        if (!group)
          this.db
            .prepare(
              'INSERT INTO coord_groups(id,coordinator,machine,collector,service) VALUES(?,?,?,?,?)',
            )
            .run(
              gid,
              participants.find((p) => p.role === 'coordinator')!.thread,
              this.config.machine,
              this.config.collectorId,
              this.config.backendUrl,
            );
        for (const { thread, role } of additions) {
          const dir = memberDirectory(this.config.spoolPath, thread),
            runtime = join(dir, gid);
          // An interrupted addition can leave files for a member whose transaction never committed.
          rmSync(runtime, { recursive: true, force: true });
          mkdirSync(runtime, { recursive: true, mode: 0o700 });
          written.push(thread);
          const token = randomBytes(32).toString('base64url'),
            cap = join(runtime, 'access.json');
          writeFileSync(cap, JSON.stringify({ service: this.config.backendUrl, token }), {
            mode: 0o600,
            flag: 'wx',
          });
          const cli = fileURLToPath(
            new URL('../../scripts/codex-status-coordinate.mjs', import.meta.url),
          );
          writeFileSync(
            join(runtime, 'coordinate'),
            '#!/bin/sh\nexport CODEX_STATUS_COORD_CONFIG=' +
              shellWord(cap) +
              '\nexec ' +
              shellWord(process.execPath) +
              ' ' +
              shellWord(cli) +
              ' "$@"\n',
            { mode: 0o700, flag: 'wx' },
          );
          writeFileSync(join(dir, gid + '.tmp'), gid, { mode: 0o600 });
          renameSync(join(dir, gid + '.tmp'), join(dir, 'current'));
          this.db
            .prepare('INSERT INTO coord_members VALUES(?,?,?,?,?)')
            .run(gid, thread, role, JSON.stringify(profiles.get(thread)), hash(token));
        }
      });
    } catch (e) {
      for (const thread of written) {
        this.clearPointer(gid, thread);
        rmSync(join(memberDirectory(this.config.spoolPath, thread), gid), {
          recursive: true,
          force: true,
        });
      }
      throw e;
    }
    this.store.changed();
    return this.view({ group: gid });
  }
  private clearPointer(gid: string, thread: string) {
    const path = join(memberDirectory(this.config.spoolPath, thread), 'current');
    if (existsSync(path) && readFileSync(path, 'utf8').trim() === gid) rmSync(path);
  }
  manage(id: string, op: 'pause' | 'resume' | 'revoke' | 'release', execution?: string) {
    const g = this.group(id);
    if (!g) throw new CoordinationError('The selected group has changed.');
    if (op === 'revoke') {
      this.transaction(() => {
        this.db.prepare('UPDATE coord_groups SET active=0,paused=1 WHERE id=?').run(id);
        this.db.prepare('UPDATE coord_members SET hash=NULL WHERE gid=?').run(id);
      });
      for (const m of this.members(g)) {
        this.clearPointer(id, m.thread);
        rmSync(join(memberDirectory(this.config.spoolPath, m.thread), id), {
          recursive: true,
          force: true,
        });
      }
    } else if (op === 'release') {
      const orphan = this.members(g).find(
        (m) => execution?.startsWith('spool:') && this.localRun(m.thread)?.uncertain === execution,
      );
      if (orphan && this.owned(g)) {
        if (!this.spool?.clearUncertain(orphan.thread))
          throw new CoordinationError('The local launcher claim changed. Refresh the group.');
        return this.view({ group: id });
      }
      const rec = execution && this.execution(execution);
      if (!rec || rec.status !== 'unknown' || !rec.sessionId || !this.owned(g))
        throw new CoordinationError('Select an unknown execution on its original machine.');
      this.member(g, rec.sessionId);
      if (this.localRun(rec.sessionId)?.busy)
        throw new CoordinationError('The local collector still has an active claim.');
      this.db.prepare('INSERT OR IGNORE INTO coord_inspected VALUES(?)').run(rec.id);
    } else
      this.db
        .prepare('UPDATE coord_groups SET paused=? WHERE id=?')
        .run(Number(op === 'pause'), id);
    this.store.changed();
    return this.view({ group: id });
  }
  private localTask(task: Task) {
    return (
      !task.demo &&
      task.collectorId === this.config.collectorId &&
      task.machine === this.config.machine
    );
  }
  private overviewMembers(tasks: Task[], includePeers = false) {
    const threads = tasks.flatMap((t) => (t.threadId && this.localTask(t) ? [t.threadId] : []));
    const byId = new Map<string, OverviewMember>();
    if (!threads.length) return byId;
    const inThreads = `thread IN (${threads.map(() => '?').join(',')})`;
    const filter = includePeers
      ? `m.gid IN (SELECT gid FROM coord_members WHERE hash IS NOT NULL AND ${inThreads})`
      : `m.${inThreads}`;
    const members = this.db
      .prepare(
        `SELECT m.thread,m.role,g.id AS "group",g.coordinator,g.paused
       FROM coord_members m JOIN coord_groups g ON g.id=m.gid
       WHERE g.active=1 AND g.machine=? AND g.collector=? AND g.service=? AND ${filter}`,
      )
      .all(
        this.config.machine,
        this.config.collectorId,
        this.config.backendUrl,
        ...threads,
      ) as OverviewMember[];
    if (!members.length) return byId;
    const ids = this.localSpool()?.taskIdsForThreads(members.map((m) => m.thread));
    for (const m of members) {
      const id = ids?.get(m.thread);
      if (id) byId.set(id, m);
    }
    return byId;
  }
  // A busy coordinator can bring an older, quiet peer into the bounded overview.
  // Allocate slots to the whole group at its first member's attention rank.
  includeOverviewPeers(tasks: Task[]) {
    const members = this.overviewMembers(tasks, true);
    if (!members.size) return tasks;
    const rosters = new Map<string, string[]>();
    for (const [id, member] of members) {
      const ids = rosters.get(member.group) ?? [];
      ids.push(id);
      rosters.set(member.group, ids);
    }
    const original = new Map(tasks.map((t) => [t.id, t]));
    const result: Task[] = [];
    for (const task of tasks) {
      if (result.length === tasks.length) break;
      const member = members.get(task.id);
      if (!member || !this.localTask(task) || task.threadId !== member.thread) {
        result.push(task);
        continue;
      }
      const ids = rosters.get(member.group);
      if (!ids) continue;
      rosters.delete(member.group);
      const peers = ids
        .map((id) => original.get(id) ?? this.store.task(id))
        .filter(
          (t): t is Task => !!t && this.localTask(t) && t.threadId === members.get(t.id)?.thread,
        );
      if (peers.length + result.length <= tasks.length) result.push(...peers);
    }
    return result;
  }
  displayTasks(tasks: Task[]): Task[] {
    const byId = this.overviewMembers(tasks);
    if (!byId.size) return tasks;
    return tasks.map((task) => {
      const member = byId.get(task.id);
      if (!member || !this.localTask(task) || member.thread !== task.threadId) return task;
      const { group, coordinator, role } = member;
      const result = { ...task, coordination: { group, coordinator, role } };
      if (
        role !== 'coordinator' ||
        task.status !== 'review' ||
        !task.endedAt ||
        task.replyQuestion ||
        task.questionControl
      )
        return result;
      const { timing, hasReturn } = this.pendingReports(group);
      if (!timing.pending && !hasReturn) return result;
      const stage = hasReturn
        ? 'Worker update awaiting coordinator turn'
        : `${timing.pending} assignment${timing.pending === 1 ? '' : 's'} awaiting a report`;
      return {
        ...result,
        status: hasReturn ? 'worker_update_queued' : 'waiting_for_workers',
        stage: stage + (member.paused ? ' · dispatch paused' : ''),
        reportTiming: timing,
      };
    });
  }
  private pendingReports(group: string) {
    // A queued follow-up shares a native thread with the active turn. Only its
    // own dispatched execution may supply an estimate for that revision.
    const assignments = this.db
      .prepare(
        `SELECT m.recipient,e.json AS execution,count(*) AS count
       FROM coord_messages m LEFT JOIN executions e ON e.id=m.execution
       WHERE m.gid=? AND m.kind='assignment' AND m.accepted=0 AND m.state IN ('queued','starting','running')
       AND NOT EXISTS (SELECT 1 FROM coord_messages r WHERE r.gid=m.gid AND r.task=m.task
         AND r.revision=m.revision AND r.kind='report')
       GROUP BY m.recipient,e.id`,
      )
      .all(group) as { recipient: string; execution: string | null; count: number }[];
    const hasReturn = !!this.db
      .prepare(
        `SELECT 1 FROM coord_messages m LEFT JOIN executions e ON e.id=m.execution
       LEFT JOIN tasks wake ON wake.id=json_extract(e.json,'$.taskId')
       WHERE m.gid=? AND m.kind IN ('report','outcome') AND m.state IN ('queued','starting','running')
       AND (e.id IS NULL OR (json_extract(e.json,'$.status') IN ('starting','running') AND
         (json_extract(wake.json,'$.endedAt') IS NULL OR
         coalesce(json_extract(wake.json,'$.runStartedAt'),'') < json_extract(e.json,'$.createdAt'))))
       LIMIT 1`,
      )
      .get(group);
    const timing: ReportTiming = {
      pending: 0,
      queued: 0,
      blocked: 0,
      missing: 0,
      earliest: 0,
      latest: 0,
      firstExpiry: 0,
    };
    for (const row of assignments) {
      timing.pending += row.count;
      if (!row.execution) {
        timing.queued += row.count;
        continue;
      }
      const run: ExecutionRecord = JSON.parse(row.execution);
      const task = run.taskId && this.store.task(run.taskId);
      if (
        !task ||
        run.status !== 'running' ||
        !run.turnStarted ||
        run.sessionId !== row.recipient ||
        task.threadId !== row.recipient ||
        !this.localTask(task) ||
        !task.runStartedAt ||
        task.runStartedAt < run.createdAt ||
        task.endedAt
      ) {
        timing.missing++;
        continue;
      }
      if (
        task.status === 'needs_input' ||
        task.replyQuestion ||
        this.runs.taskControls(task.id)?.questionControl?.blocking
      ) {
        timing.blocked++;
        continue;
      }
      const duration = task.timeRemaining && reportDuration(task.timeRemaining);
      if (
        !duration ||
        task.status !== 'running' ||
        !task.timeRemainingAt ||
        task.timeRemainingAt < task.runStartedAt
      ) {
        timing.missing++;
        continue;
      }
      const reportedAt = Date.parse(task.timeRemainingAt);
      const end = reportedAt + duration.high;
      // Concurrent reports arrive by the slowest worker. Once even one window
      // expires without a report, its old upper bound can no longer be trusted.
      timing.earliest = Math.max(timing.earliest, reportedAt + duration.low);
      timing.latest = Math.max(timing.latest, end);
      timing.firstExpiry = Math.min(timing.firstExpiry || end, end);
    }
    return { timing, hasReturn };
  }
  private history(g: Group, actor?: Member, reports = false, before = Number.MAX_SAFE_INTEGER) {
    const worker = actor?.role !== 'coordinator' && actor?.thread;
    const rows = this.db
      .prepare(
        `SELECT * FROM coord_messages WHERE gid=? AND seq<?
      ${worker ? 'AND (sender=? OR recipient=?)' : ''} ${reports ? "AND kind IN ('report','outcome')" : ''} ORDER BY seq DESC LIMIT 30`,
      )
      .all(g.id, before, ...(worker ? [worker, worker] : [])) as unknown as Message[];
    return rows.map(publicMessage);
  }
  view(selection: { group?: string; thread?: string } = {}): GroupView {
    const groups = this.db
      .prepare(
        `
      SELECT g.id,g.coordinator,coalesce(n.name,
        (SELECT json_extract(t.json,'$.title') FROM tasks t WHERE t.collector=g.collector AND json_extract(t.json,'$.threadId')=g.coordinator ORDER BY t.created DESC LIMIT 1),
        json_extract(s.json,'$.title'),g.coordinator) AS title
      FROM coord_groups g LEFT JOIN session_names n ON n.collector=g.collector AND n.id=g.coordinator
      LEFT JOIN sessions s ON s.collector=g.collector AND s.id=g.coordinator
      WHERE g.active=1 ORDER BY g.rowid`,
      )
      .all() as NonNullable<GroupView['groups']>;
    const member = selection.thread ? this.membership(selection.thread) : undefined;
    const id =
      member?.gid ??
      selection.group ??
      (!selection.thread && groups.length === 1 ? groups[0].id : undefined);
    return { ...this.groupView(id ? this.group(id) : undefined), groups };
  }
  private groupView(g?: Group, actor?: Member): GroupView {
    const info: MemberInfo[] = g
      ? this.members(g)
          .filter((m) => !actor || actor.role === 'coordinator' || actor.thread === m.thread)
          .map((m) => ({
            thread: m.thread,
            role: m.role,
            profile: JSON.parse(m.profile),
            helper: helperPath(this.config.spoolPath, g.id, m.thread),
            latestAssignment: this.db
              .prepare(
                "SELECT task,revision,state,accepted FROM coord_messages WHERE gid=? AND kind='assignment' AND recipient=? ORDER BY seq DESC LIMIT 1",
              )
              .get(g.id, m.thread) as MemberInfo['latestAssignment'],
            latestReport: this.db
              .prepare(
                "SELECT task,revision,json_extract(payload,'$.status') status FROM coord_messages WHERE gid=? AND kind='report' AND sender=? ORDER BY seq DESC LIMIT 1",
              )
              .get(g.id, m.thread) as MemberInfo['latestReport'],
            hold: this.unknown(m.thread),
            control: this.runs.liveTurn(m.thread),
          }))
      : [];
    return {
      supportsMemberAddition: true,
      group: g?.id ?? null,
      coordinator: g?.coordinator ?? null,
      machine: this.config.machine,
      collector: this.config.collectorId,
      service: this.config.backendUrl,
      paused: !!g?.paused,
      issue:
        g && !this.owned(g)
          ? 'Dispatch held. This group belongs to ' +
            g.machine +
            ' / ' +
            g.collector +
            ' at ' +
            g.service +
            '. Restore its original configuration or revoke and enroll on this service.'
          : undefined,
      participants: info,
      messages: g ? this.history(g, actor) : [],
    };
  }
  private add(
    g: Group,
    key: string,
    kind: Message['kind'],
    task: string,
    revision: number,
    sender: string,
    recipient: string,
    payload: string,
  ) {
    this.db
      .prepare(
        'INSERT INTO coord_messages(gid,key,kind,task,revision,sender,recipient,returnTo,payload) VALUES(?,?,?,?,?,?,?,?,?)',
      )
      .run(g.id, key, kind, task, revision, sender, recipient, g.coordinator, payload);
    this.store.changed();
    return this.message(g, key)!;
  }
  private message(g: Group, key: string) {
    return this.db.prepare('SELECT * FROM coord_messages WHERE gid=? AND key=?').get(g.id, key) as
      Message | undefined;
  }
  async command(token: string, parse: () => AgentCommand) {
    const actor =
      token &&
      (this.db
        .prepare('SELECT gid,thread,role,profile FROM coord_members WHERE hash=?')
        .get(hash(token)) as Member | undefined);
    const g = actor ? this.group(actor.gid) : undefined;
    if (!actor || !g || !this.owned(g))
      throw new CoordinationError(
        'An enrolled participant credential on this service is required.',
        401,
      );
    const cmd = parse();
    if (cmd.op === 'inspect') {
      const view = this.groupView(g, actor);
      return {
        ...view,
        participants: view.participants.map((p) => ({
          ...p,
          helper: p.thread === actor.thread ? p.helper : undefined,
        })),
      };
    }
    if (cmd.op === 'reports') return { messages: this.history(g, actor, true, cmd.before) };
    if (cmd.op !== 'report' && actor.role !== 'coordinator')
      throw new CoordinationError('Coordinator access required.', 403);
    if (cmd.op === 'steer') {
      const target = this.member(g, cmd.to);
      if (target.role === 'coordinator')
        throw new CoordinationError('Choose a worker or integration participant.');
      const digest = hash(JSON.stringify(cmd));
      const previous = this.db
        .prepare('SELECT * FROM coord_steers WHERE gid=? AND key=?')
        .get(g.id, cmd.key);
      if (previous) {
        if (previous.digest !== digest) throw new CoordinationError('Correction key conflict.');
        return { state: previous.state };
      }
      const live = this.runs.liveTurn(target.thread);
      if (live?.execution !== cmd.execution || live.turn !== cmd.turn)
        throw new CoordinationError(
          'That execution and turn are no longer current on this participant.',
        );
      this.db
        .prepare("INSERT INTO coord_steers VALUES(?,?,?,'sending')")
        .run(g.id, cmd.key, digest);
      let state = 'acknowledged';
      try {
        await this.runs.steer(cmd.execution, cmd.text, cmd.turn);
      } catch {
        state = 'unconfirmed';
      }
      this.db
        .prepare('UPDATE coord_steers SET state=? WHERE gid=? AND key=?')
        .run(state, g.id, cmd.key);
      return { state };
    }
    const key = 'assignment:' + cmd.task + ':' + cmd.revision;
    const assignment = this.message(g, key);
    const latest = this.db
      .prepare(
        "SELECT * FROM coord_messages WHERE gid=? AND task=? AND kind='assignment' ORDER BY revision DESC LIMIT 1",
      )
      .get(g.id, cmd.task) as Message | undefined;
    if (cmd.op === 'submit') {
      const target = this.member(g, cmd.to);
      if (target.role === 'coordinator')
        throw new CoordinationError('Choose a worker or integration participant.');
      if (assignment) {
        if (assignment.recipient !== target.thread || assignment.payload !== cmd.text)
          throw new CoordinationError(
            'This task revision already has different instructions or recipient.',
          );
        return publicMessage(assignment);
      }
      if (cmd.revision !== (latest?.revision ?? 0) + 1)
        throw new CoordinationError('Use the next consecutive revision for this logical task.');
      return publicMessage(
        this.add(
          g,
          key,
          'assignment',
          cmd.task,
          cmd.revision,
          actor.thread,
          target.thread,
          cmd.text,
        ),
      );
    }
    if (!assignment) throw new CoordinationError('No such assignment revision.', 404);
    if (cmd.op === 'report') {
      if (actor.role === 'coordinator' || assignment.recipient !== actor.thread)
        throw new CoordinationError('This assignment belongs to another participant.', 403);
      if (
        !assignment.execution ||
        !this.reservation(assignment) ||
        assignment.state === 'cancelled'
      )
        throw new CoordinationError('This assignment has not been dispatched.');
      const payload = JSON.stringify(cmd.report),
        reportKey = 'report:' + assignment.seq + ':' + hash(payload);
      const message =
        this.message(g, reportKey) ??
        this.add(
          g,
          reportKey,
          'report',
          cmd.task,
          cmd.revision,
          actor.thread,
          g.coordinator,
          payload,
        );
      return { ...publicMessage(message), superseded: latest?.revision !== cmd.revision };
    }
    if (cmd.op === 'cancel') {
      if (assignment.state !== 'cancelled') {
        if (
          assignment.state !== 'queued' ||
          (assignment.execution && this.execution(assignment.execution))
        )
          throw new CoordinationError('Only queued, undispatched assignments can be cancelled.');
        this.db
          .prepare("UPDATE coord_messages SET state='cancelled' WHERE seq=?")
          .run(assignment.seq);
        this.store.changed();
      }
    } else {
      if (latest?.seq !== assignment.seq)
        throw new CoordinationError('Acceptance must name the current revision.');
      if (!assignment.execution || !this.reservation(assignment))
        throw new CoordinationError('Only dispatched assignments can be accepted.');
      if (!assignment.accepted) {
        this.db.prepare('UPDATE coord_messages SET accepted=1 WHERE seq=?').run(assignment.seq);
        this.store.changed();
      }
    }
    return publicMessage(this.message(g, key)!);
  }
  private terminal(g: Group, m: Message, state: string, detail: string | null) {
    this.transaction(() => {
      this.db
        .prepare('UPDATE coord_messages SET state=?,detail=? WHERE seq=?')
        .run(state, detail, m.seq);
      this.store.changed();
      if (m.kind !== 'assignment') return;
      const reported = this.db
        .prepare(
          "SELECT 1 FROM coord_messages WHERE gid=? AND task=? AND revision=? AND kind='report'",
        )
        .get(g.id, m.task, m.revision);
      if (reported && state === 'ended') return;
      const key = 'outcome:' + m.seq;
      if (!this.message(g, key))
        this.add(
          g,
          key,
          'outcome',
          m.task,
          m.revision,
          'service',
          g.coordinator,
          JSON.stringify({
            worker: m.recipient,
            execution: m.execution,
            state,
            report: reported ? 'received' : 'missing',
            detail,
          }),
        );
    });
  }
  private reconcile(g: Group) {
    const pending = this.db
      .prepare(
        `SELECT * FROM coord_messages WHERE gid=? AND execution IS NOT NULL AND state IN ('queued','starting','running')`,
      )
      .all(g.id) as unknown as Message[];
    for (const m of pending) {
      let rec: ExecutionRecord | null;
      try {
        rec = this.reservation(m);
      } catch (e) {
        if (!(e instanceof CoordinationError)) throw e;
        this.terminal(g, m, 'needs-setup', e.message);
        continue;
      }
      if (!rec) {
        // Either no reservation committed or the collector lost its attach race before starting.
        if (m.state !== 'queued')
          this.db.prepare("UPDATE coord_messages SET state='queued' WHERE seq=?").run(m.seq);
        continue;
      }
      if (inFlight(rec.status)) {
        if (m.state !== rec.status)
          this.db.prepare('UPDATE coord_messages SET state=? WHERE seq=?').run(rec.status, m.seq);
      } else
        this.terminal(
          g,
          m,
          rec.status === 'failed' &&
            !rec.turnStarted &&
            rec.error?.includes('Coordination needs setup')
            ? 'needs-setup'
            : rec.status,
          rec.error ?? null,
        );
    }
  }
  private async dispatch(g: Group, member: Member) {
    const rows = this.db
      .prepare(
        "SELECT * FROM coord_messages WHERE gid=? AND recipient=? AND state IN ('queued','starting','running') ORDER BY seq LIMIT 4",
      )
      .all(g.id, member.thread) as unknown as Message[];
    const head = rows[0];
    if (!head || head.state !== 'queued' || this.unknown(member.thread)) return;
    let input: ExecutionRequest;
    const guard = () => {
      const current = this.group(g.id),
        m = this.message(g, head.key);
      if (
        this.closing ||
        current?.id !== g.id ||
        current.paused ||
        !this.owned(current) ||
        m?.state !== 'queued' ||
        this.unknown(member.thread)
      )
        throw new Deferred();
      const claim = this.localRun(member.thread);
      if (!claim) throw needs(member.thread, 'Local collector ownership is unavailable.');
      if (claim.busy) throw new Deferred();
    };
    try {
      guard();
      if (head.launch) input = JSON.parse(head.launch);
      else {
        const batch =
          member.role === 'coordinator'
            ? rows.filter((m) => m.state === 'queued' && !m.launch)
            : [head];
        const prompt =
          member.role === 'coordinator'
            ? 'Coordination returns for your review. Readiness is a worker claim. Each event belongs to the indicated revision.\n' +
              batch
                .map((m) =>
                  JSON.stringify({
                    kind: m.kind,
                    task: m.task,
                    revision: m.revision,
                    from: m.sender,
                    body: JSON.parse(m.payload),
                  }),
                )
                .join('\n')
            : head.payload +
              '\n\nCoordination assignment ' +
              JSON.stringify({
                group: g.id,
                task: head.task,
                revision: head.revision,
                from: head.sender,
                to: head.recipient,
                returnTo: g.coordinator,
              }) +
              '\nUse your local helper to report this exact task and revision before ending your turn. Run help for the JSON contract.';
        input = executionSchema.parse({
          ...JSON.parse(member.profile),
          mode: 'resume',
          sessionId: member.thread,
          id: randomUUID(),
          prompt,
        });
        const launch = JSON.stringify(input);
        this.transaction(() => {
          for (const m of batch)
            this.db
              .prepare('UPDATE coord_messages SET execution=?,launch=? WHERE seq=?')
              .run(input.id, launch, m.seq);
        });
      }
      await this.runs.launch(input, { group: g.id, guard });
    } catch (e) {
      if (
        e instanceof Deferred ||
        e instanceof ExecutionCapacityError ||
        e instanceof ExecutionSessionConflictError
      )
        return;
      const detail =
        e instanceof CoordinationError || e instanceof DirectoryError
          ? e.message
          : 'Needs setup. Check the recorded launch settings and execution service.';
      const batch = this.message(g, head.key);
      const failed = batch?.execution
        ? (this.db
            .prepare('SELECT * FROM coord_messages WHERE gid=? AND execution=?')
            .all(g.id, batch.execution) as unknown as Message[])
        : [head];
      for (const m of failed) this.terminal(g, m, 'needs-setup', detail);
    }
  }
  private async pump() {
    const groups = this.db
      .prepare(
        'SELECT * FROM coord_groups WHERE active=1 AND machine=? AND collector=? AND service=?',
      )
      .all(this.config.machine, this.config.collectorId, this.config.backendUrl) as Group[];
    const ready = new Map<string, Group>();
    for (const group of groups) {
      this.reconcile(group);
      if (!group.paused) ready.set(group.id, group);
    }
    if (!ready.size) return;
    // Let the oldest queued recipient try first, including across groups sharing one execution slot.
    const recipients = this.db
      .prepare(
        `SELECT m.gid,m.thread,m.role,m.profile FROM coord_members m
      JOIN coord_messages q ON q.gid=m.gid AND q.recipient=m.thread
      WHERE m.hash IS NOT NULL AND q.state='queued' GROUP BY m.gid,m.thread ORDER BY min(q.seq)`,
      )
      .all() as Member[];
    for (const member of recipients) {
      const group = ready.get(member.gid);
      if (group) await this.dispatch(group, member);
    }
  }
  tick() {
    if (!this.ticking && !this.closing)
      this.ticking = this.pump().finally(() => {
        this.ticking = undefined;
      });
    return this.ticking ?? Promise.resolve();
  }
  async close() {
    this.closing = true;
    clearInterval(this.timer);
    await this.ticking;
    this.spool?.close();
  }
}
