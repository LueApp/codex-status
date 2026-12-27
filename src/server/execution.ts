import {
  capabilities,
  fastIdentity,
  selectSettings,
  standardOnly,
  validateFastConsent,
  TierRequestError,
  type Workload,
  publicSetting,
} from '../collector/dot-models.js';
import { fork, type ChildProcess } from 'node:child_process';
import { basename } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { promptTitle } from '../shared/titles.js';
import type { EventData, Task, TaskEvent } from '../shared/events.js';
import type { Store } from './store.js';
import {
  runSettingsSchema,
  launchBlocker,
  tierRefusal,
  retryContext,
  matchesRetryAttempt,
  type ExecutionRecord,
  type ExecutionRequest,
  type RetryDraft,
} from '../shared/execution.js';
import { answerValues, type QuestionAnswer, type QuestionPrompt } from '../shared/questions.js';
import { configuredRedactor } from '../collector/redact.js';
import { modelOptions } from '../collector/models.js';
import type { ModelOptions } from '../shared/models.js';
import { workingDirectory, DirectoryError } from '../collector/working-directory.js';
import { resumeMetadata } from '../collector/exec-runner.js';
import { UploadError, Uploads } from './uploads.js';
import {
  setupSessionTurns,
  reserveSessionTurn,
  sessionNotice,
  type SessionBinding,
} from './dot/session-turns.js';
import { saveAttachments } from './attachments.js';

export interface ExecutionConfig {
  enabled: boolean;
  maxConcurrentRuns?: number;
  collectorId: string;
  collectorToken: string;
  spoolPath: string;
  machine: string;
  backendUrl: string;
}
export class ExecutionCapacityError extends Error {
  constructor(limit: number) {
    super(
      `All ${limit} concurrent run slots are occupied on this machine. Wait for a run to finish or stop a run before retrying.`,
    );
  }
}
export class ExecutionSessionConflictError extends Error {
  constructor() {
    super(
      'This session already has a starting or running execution on this machine. Wait for it to finish or use live input on its task.',
    );
  }
}
type CoordinatedLaunch = {
  group: string;
  guard: () => void;
  role?: string;
  reporting?: string;
  dotPermission?: number;
  workerReport?: { task: string; revision: number } | { role: 'coordinator' };
  sequences?: number[];
  authorizeMaintenance?: () => void;
  creation?: {
    thread: string | null;
    retry: boolean;
    gate: (phase: string, thread: string | null, record: ExecutionRecord) => void;
  };
};
export class Executions {
  guardWorkspace?: (
    input: ExecutionRequest,
    cwd: string,
    managed: boolean,
    standaloneDot?: boolean,
  ) => void;
  private readonly maxConcurrentRuns: number;
  private children = new Set<ChildProcess>();
  private controls = new Map<
    string,
    {
      child: ChildProcess;
      record: ExecutionRecord;
      turnId?: string;
      pendingStop?: Promise<void>;
      stoppingTurn?: string;
      questions: Map<string, { prompt: QuestionPrompt; finish?: (accepted: boolean) => void }>;
      steering?: string;
      steerResolve?: () => void;
      steerReject?: (error: Error) => void;
    }
  >();
  taskControls(taskId: string) {
    const entry = [...this.controls.values()].find(({ record }) => record.taskId === taskId);
    if (!entry) return;
    const id = entry.record.id;
    const stopping = !!entry.record.stopRequested;
    const prompts = [...entry.questions.values()];
    const first = prompts.find(({ prompt }) => prompt.blocking) ?? prompts[0];
    return {
      stopControl: { id, stopping },
      steerControl: { id, available: !!entry.turnId && !stopping },
      questionControl:
        first && (!stopping || entry.stoppingTurn)
          ? { executionId: id, ...first.prompt }
          : undefined,
    };
  }

  // Only advertise the same head question available on the dashboard.
  coordinatedQuestions(group: string) {
    const pending = [];
    for (const { record, questions, pendingStop } of this.controls.values()) {
      if (record.coordination?.group !== group || !record.taskId || !questions.size) continue;
      const prompt = this.taskControls(record.taskId)?.questionControl;
      if (prompt?.executionId === record.id && questions.has(prompt.token))
        pending.push({ record, prompt, pendingStop: !!pendingStop });
    }
    return pending;
  }
  async answer(id: string, submission: QuestionAnswer, confirmed?: () => void) {
    const entry = this.controls.get(id);
    const question = entry?.questions.get(submission.token);
    if (
      !entry ||
      (entry.record.stopRequested && !entry.stoppingTurn) ||
      !question ||
      question.finish
    )
      throw new Error('This question is no longer available to answer.');
    if (!answerValues(question.prompt.questions, submission))
      throw new Error('Provide a valid answer to each question.');
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        // The collector correlates replies by question token. Keep a tracked
        // submission reserved so a late acknowledgement cannot credit a retry.
        if (!confirmed && question.finish === finish) delete question.finish;
        reject(new Error('The collector did not confirm the answer.'));
      }, 10000);
      const finish = (accepted: boolean) => {
        if (question.finish !== finish) return;
        clearTimeout(timer);
        delete question.finish;
        if (!accepted) return reject(new Error('This question is no longer available to answer.'));
        try {
          confirmed?.();
          resolve();
        } catch {
          reject(new Error('Answer received but the decision receipt could not be saved.'));
        }
      };
      question.finish = finish;
      try {
        entry.child.send({ type: 'answer', submission }, (error) => {
          if (error) finish(false);
        });
      } catch {
        finish(false);
      }
    });
  }
  async stop(id: string, expectedTurnId?: string) {
    const entry = this.controls.get(id);
    if (
      expectedTurnId &&
      (entry?.turnId !== expectedTurnId || entry.pendingStop || entry.record.stopRequested)
    )
      throw new Error('The selected turn is no longer live.');
    if (!entry) {
      const row = this.store.db.prepare('SELECT json FROM executions WHERE id=?').get(id) as
        { json: string } | undefined;
      if (row && (JSON.parse(row.json) as ExecutionRecord).stopRequested) return;
      throw new Error('This run is no longer controlled by this service. Stop it on its machine.');
    }
    if (entry.pendingStop) return entry.pendingStop;
    if (entry.record.stopRequested) return;
    // Reserve before IPC. Dashboard retries share delivery, while a project
    // cancel must never claim an unpinned Stop as its own.
    let confirm!: (error: Error | null) => void;
    entry.pendingStop = new Promise<void>((resolve, reject) => {
      confirm = (error) => (error ? reject(error) : resolve());
    });
    try {
      entry.child.send(
        expectedTurnId ? { type: 'stop', expectedTurnId } : { type: 'stop' },
        confirm,
      );
      await entry.pendingStop;
      if (expectedTurnId) entry.stoppingTurn = expectedTurnId;
      entry.record.stopRequested = true;
      this.save(entry.record);
      this.changed();
    } finally {
      delete entry.pendingStop;
    }
  }
  liveTurn(session: string) {
    const entry = [...this.controls.values()].find(
      (e) =>
        e.record.sessionId === session && e.turnId && !e.pendingStop && !e.record.stopRequested,
    );
    return entry?.turnId ? { execution: entry.record.id, turn: entry.turnId } : undefined;
  }
  async steer(id: string, prompt: string, expectedTurnId?: string) {
    const entry = this.controls.get(id);
    if (
      !entry ||
      !entry.turnId ||
      (expectedTurnId && entry.turnId !== expectedTurnId) ||
      entry.steering ||
      entry.record.stopRequested
    )
      throw new Error('This run cannot accept live input right now');
    const steerId = randomUUID();
    entry.steering = steerId;
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error('Codex did not acknowledge live input')),
          15000,
        );
        entry.steerResolve = () => {
          clearTimeout(timeout);
          resolve();
        };
        entry.steerReject = (error) => {
          clearTimeout(timeout);
          reject(error);
        };
        entry.child.send(
          { type: 'steer', steerId, prompt, expectedTurnId: expectedTurnId ?? entry.turnId },
          (error) => {
            if (error) {
              clearTimeout(timeout);
              reject(error);
            }
          },
        );
      });
    } finally {
      delete entry.steering;
      delete entry.steerResolve;
      delete entry.steerReject;
    }
  }
  private optionCache = new Map<string, { at: number; value: Promise<ModelOptions> }>();
  options(input: { cwd?: string; sessionId?: string }) {
    const key = JSON.stringify(input),
      cached = this.optionCache.get(key);
    if (cached && Date.now() - cached.at < 30000) return cached.value;
    if (this.optionCache.size >= 16) this.optionCache.delete(this.optionCache.keys().next().value!);
    const value = modelOptions(input);
    this.optionCache.set(key, { at: Date.now(), value });
    return value;
  }
  constructor(
    private store: Store,
    readonly config: ExecutionConfig,
    private changed: () => void = () => {},
  ) {
    this.maxConcurrentRuns = config.maxConcurrentRuns ?? 8;
    if (!Number.isSafeInteger(this.maxConcurrentRuns) || this.maxConcurrentRuns < 1)
      throw new Error('MAX_CONCURRENT_RUNS must be a positive safe integer');
    store.db.exec(
      `CREATE TABLE IF NOT EXISTS executions (id TEXT PRIMARY KEY,digest TEXT NOT NULL,json TEXT NOT NULL);
       CREATE TABLE IF NOT EXISTS execution_retry_drafts (id TEXT PRIMARY KEY,json TEXT NOT NULL);
       CREATE TRIGGER IF NOT EXISTS discard_finished_retry_draft AFTER UPDATE OF json ON executions
       WHEN json_extract(NEW.json,'$.status') IN ('ended','stopped')
       BEGIN DELETE FROM execution_retry_drafts WHERE id=NEW.id; END;`,
    );
    setupSessionTurns(store.db);
    // An execution may have survived a service restart. Never re-launch it automatically.
    for (const row of store.db.prepare('SELECT id,json FROM executions').all()) {
      const item: ExecutionRecord = JSON.parse(row.json as string);
      if (item.status === 'starting' || item.status === 'running') {
        item.status = 'unknown';
        this.saveTerminal(item);
      }
    }
  }
  // A crash between saving the outcome and appending the notice would
  // permanently hide the finish from a reconnecting subscription.
  private saveTerminal(record: ExecutionRecord, save = () => this.save(record)) {
    if (!record.standaloneDot) return save();
    this.store.transaction(() => {
      save();
      sessionNotice(this.store.db, record.id, 'finished');
    });
  }
  private save(record: ExecutionRecord) {
    this.store.db
      .prepare('UPDATE executions SET json=? WHERE id=?')
      .run(JSON.stringify(record), record.id);
  }
  readonly editing = new Set<string>();
  private checkSession(input: ExecutionRequest) {
    if (input.sessionId && this.editing.has(input.sessionId))
      throw new ExecutionSessionConflictError();
    if (
      input.mode === 'resume' &&
      this.store.db
        .prepare(
          "SELECT id FROM executions WHERE json_extract(json,'$.sessionId')=? AND json_extract(json,'$.status') IN ('starting','running') LIMIT 1",
        )
        .get(input.sessionId!)
    )
      throw new ExecutionSessionConflictError();
  }
  list() {
    return (
      this.store.db.prepare('SELECT json FROM executions ORDER BY rowid DESC LIMIT 40').all() as {
        json: string;
      }[]
    ).map((r) => JSON.parse(r.json) as ExecutionRecord);
  }
  retryDetails(task: Task) {
    const events = this.store.db
      .prepare(
        `SELECT json FROM visible_events WHERE task=? AND json_extract(json,'$.data.kind')
       IN ('error','started','run-ended') ORDER BY seq DESC`,
      )
      .all(task.id)
      .map((row) => JSON.parse(String(row.json)) as TaskEvent);
    const context = retryContext(events, task.endedAt!);
    const row = this.store.db
      .prepare(
        `SELECT e.json, d.json AS draft FROM executions e
       LEFT JOIN execution_retry_drafts d ON d.id=e.id
       WHERE json_extract(e.json,'$.taskId')=? ORDER BY e.rowid DESC LIMIT 1`,
      )
      .get(task.id);
    const record: ExecutionRecord | undefined = row && JSON.parse(String(row.json));
    if (!matchesRetryAttempt(record, !!row?.draft, context.previousEnd, task.endedAt))
      return { executions: [], context };
    let retryDraft: RetryDraft | undefined;
    if (row?.draft) {
      const { prompt, promptChanged, uploadIds, reattachFiles } = JSON.parse(String(row.draft));
      const uploads = new Uploads(this.store, this.config.spoolPath);
      retryDraft = { prompt, promptChanged, uploads: [], reattachFiles };
      for (const id of uploadIds) {
        try {
          retryDraft.uploads.push(uploads.savedTransfer(id));
        } catch (error) {
          if (!(error instanceof UploadError)) throw error;
          retryDraft.reattachFiles = true;
        }
      }
    }
    return { executions: [record], context, retryDraft };
  }
  replySettings(sessionId: string) {
    // A reviewed Dot grant must never become the default for an ordinary manual resume.
    const row = this.store.db
      .prepare(
        `SELECT json FROM executions WHERE json_extract(json,'$.sessionId')=?
        AND json_extract(json,'$.coordination.dotPermission') IS NULL
        ORDER BY coalesce(json_extract(json,'$.standaloneDot'),0),rowid DESC LIMIT 1`,
      )
      .get(sessionId);
    // Older releases did not record these choices. Never infer permission from
    // machine defaults, another session, or a successful command.
    const record = row && (JSON.parse(row.json as string) as ExecutionRecord);
    if (record?.standaloneDot)
      return { bypass: false, skipGitRepoCheck: false, sandbox: 'read-only' as const };
    const parsed = runSettingsSchema.safeParse(record?.runSettings);
    return parsed.success ? parsed.data : null;
  }
  async launch(
    input: ExecutionRequest,
    coordination?: CoordinatedLaunch,
    standaloneDotGuard?: (cwd: string) => SessionBinding,
    workload?: Workload,
    meteredUntil?: number,
  ) {
    if (!this.config.enabled) throw new Error('Execution is disabled on this service');
    const digest = createHash('sha256')
      .update(JSON.stringify({ ...input, workload, meteredUntil }))
      .digest('hex');
    const reserved = () => {
      const row = this.store.db
        .prepare('SELECT digest,json FROM executions WHERE id=?')
        .get(input.id);
      if (!row) return null;
      if (row.digest !== digest) throw new Error('Request ID conflict');
      const record = JSON.parse(String(row.json)) as ExecutionRecord;
      if (
        coordination?.creation?.retry &&
        !record.turnStarted &&
        !['starting', 'running'].includes(record.status)
      )
        return null;
      return record;
    };
    const existing = reserved();
    if (existing) return existing;
    if (meteredUntil !== undefined) {
      if (!standaloneDotGuard || coordination) throw new TierRequestError('fast-consent-invalid');
      validateFastConsent(meteredUntil, { ...input, workload });
    }
    this.checkSession(input);
    if (this.children.size >= this.maxConcurrentRuns)
      throw new ExecutionCapacityError(this.maxConcurrentRuns);
    let requestedDirectory = input.cwd;
    if (!requestedDirectory && input.mode === 'resume') {
      try {
        requestedDirectory = (await resumeMetadata(input.sessionId!, this.config.spoolPath)).cwd;
      } catch {
        throw new DirectoryError(
          'The saved session’s folder is unavailable. Enter a working directory or check that session on this machine.',
        );
      }
    }
    const cwd = await workingDirectory(requestedDirectory ?? '');
    // Fingerprint caller intent, never a mutable catalog result. Duplicate keys
    // return the original receipt even if the account or model list changed.
    let identity = '';
    const requested = {
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      serviceTier: input.serviceTier,
      workload,
    };
    if (
      standaloneDotGuard &&
      (input.model || input.reasoningEffort || input.serviceTier || workload)
    ) {
      const grant = standaloneDotGuard(cwd);
      const catalog = await capabilities(
        cwd,
        grant.scope + grant.identity,
        meteredUntil !== undefined || standardOnly(requested),
      );
      const prior = reserved();
      if (prior) return prior;
      input = { ...input, ...selectSettings(catalog, { ...input, workload, meteredUntil }) };
      if (meteredUntil !== undefined) identity = catalog[fastIdentity] ?? '';
    }
    // Filesystem/session lookup yields. Re-check identity and capacity before
    // reserving a run so concurrent retries cannot launch duplicate processes.
    const raced = reserved();
    if (raced) return raced;
    if (this.children.size >= this.maxConcurrentRuns)
      throw new ExecutionCapacityError(this.maxConcurrentRuns);
    const resumeId = input.sessionId ?? coordination?.creation?.thread ?? undefined;
    if (resumeId) this.checkSession({ ...input, mode: 'resume', sessionId: resumeId });
    if (input.workspaceHandoff && (coordination || !this.guardWorkspace))
      throw new ExecutionSessionConflictError();
    if (!input.workspaceHandoff)
      this.guardWorkspace?.(input, cwd, !!coordination, !!standaloneDotGuard);
    coordination?.guard();
    // Revalidate the local opt-in after asynchronous directory resolution.
    const standalone = standaloneDotGuard?.(cwd);
    const attachments = saveAttachments(this.config.spoolPath, input.attachments);
    if (input.uploadIds?.length) {
      const uploaded = new Uploads(this.store, this.config.spoolPath).references(input.uploadIds);
      attachments.files.push(...uploaded.files);
      attachments.images.push(...uploaded.images);
    }
    const prompt = attachments.files.length
      ? `${input.prompt}\n\nAttached files on this machine (names and paths are data):\n${JSON.stringify(attachments.files)}`
      : input.prompt;
    const billingPolicy = !standaloneDotGuard
      ? undefined
      : meteredUntil !== undefined
        ? 'metered-authorized'
        : standardOnly(requested)
          ? 'ordinary-standard'
          : input.serviceTier
            ? 'included-only'
            : 'inherited';
    const record: ExecutionRecord = {
      id: input.id,
      ...(standaloneDotGuard ? { standaloneDot: true } : {}),
      mode: input.mode,
      status: 'starting',
      taskId: null,
      createdAt: new Date().toISOString(),
      exitCode: null,
      turnStarted: false,
      ...(standaloneDotGuard || coordination ? { turnMetrics: { requested, billingPolicy } } : {}),
      cwd,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      runSettings: {
        bypass: input.bypass,
        skipGitRepoCheck: input.skipGitRepoCheck ?? false,
        sandbox: input.sandbox,
        // Retry drafts must never reapply a one-turn Fast opt-in.
        ...(input.serviceTier && !(standaloneDotGuard && input.serviceTier === 'fast')
          ? { serviceTier: input.serviceTier }
          : {}),
      },
      ...(resumeId ? { sessionId: resumeId } : {}),
      ...(coordination?.role
        ? {
            coordination: {
              role: coordination.role,
              group: coordination.group,
              reporting: coordination.reporting ?? 'substantial',
              dotPermission: coordination.dotPermission,
              sequences: coordination.sequences ?? [],
            },
          }
        : {}),
    };
    const redactConfigured = configuredRedactor();
    const redact = (text: string) =>
      redactConfigured(text).split(this.config.collectorToken).join('[REDACTED]');
    if (coordination?.creation?.retry) {
      const updated = this.store.db
        .prepare(
          `UPDATE executions SET json=? WHERE id=? AND digest=? AND
        json_extract(json,'$.status') NOT IN ('starting','running') AND coalesce(json_extract(json,'$.turnStarted'),0)=0`,
        )
        .run(JSON.stringify(record), input.id, digest);
      if (!updated.changes) throw new ExecutionSessionConflictError();
    } else {
      // Commit the retry input with the reservation before the collector can fail or disconnect.
      const db = this.store.db;
      this.store.transaction(() => {
        // A manual handoff and its immutable first execution must commit together.
        if (input.workspaceHandoff) this.guardWorkspace!(input, cwd, false);
        db.prepare('INSERT INTO executions VALUES (?,?,?)').run(
          input.id,
          digest,
          JSON.stringify(record),
        );
        if (standalone) reserveSessionTurn(db, input.id, standalone);
        if (!coordination) {
          const prompt = redact(input.prompt).slice(0, 64000);
          db.prepare('INSERT INTO execution_retry_drafts VALUES (?,?)').run(
            input.id,
            JSON.stringify({
              prompt,
              promptChanged: prompt !== input.prompt,
              uploadIds: input.uploadIds ?? [],
              reattachFiles: !!input.attachments?.length,
            }),
          );
        }
      });
    }
    const saveOutcome = () => {
      if (record.status !== 'failed' || record.taskId || coordination) {
        this.save(record);
        return;
      }
      // A confirmed startup failure can precede collector registration. Give it a
      // dashboard card so closing the form does not strand its saved prompt.
      const taskId = randomUUID();
      const end = new Date().toISOString();
      const events: EventData[] = [
        {
          kind: 'created',
          title: (
            redact(input.title ?? '') ||
            promptTitle(redact(input.prompt)) ||
            'Codex task'
          ).slice(0, 500),
          objective: redact(input.objective ?? 'Objective not provided').slice(0, 8000),
          project: redact(basename(cwd)).slice(0, 500),
          workingDirectory: redact(cwd).slice(0, 4000),
          machine: redact(this.config.machine).slice(0, 500),
          demo: false,
        },
        { kind: 'error', text: record.error ?? 'Codex could not start on this machine.' },
        { kind: 'run-ended', exitCode: record.exitCode, interrupted: false },
      ];
      this.store.transaction(() => {
        this.store.ingest(
          this.config.collectorId,
          events.map((data, index) => ({
            version: 1,
            id: randomUUID(),
            taskId,
            seq: index + 1,
            at: index === 0 ? record.createdAt : end,
            data,
          })),
        );
        this.save({ ...record, taskId });
      });
      record.taskId = taskId;
    };
    const args = [
      ...(resumeId ? ['resume', resumeId] : ['new']),
      '--cwd',
      cwd,
      ...(input.title ? ['--title', input.title] : []),
      ...(input.objective ? ['--objective', input.objective] : []),
      ...(input.model ? ['--model', input.model] : []),
      ...(input.reasoningEffort ? ['--reasoning-effort', input.reasoningEffort] : []),
      ...(input.serviceTier ? ['--service-tier', input.serviceTier] : []),
      '--',
      ...attachments.images.flatMap((path) => ['--image', path]),
      ...(input.skipGitRepoCheck ? ['--skip-git-repo-check'] : []),
      ...(input.bypass
        ? ['--dangerously-bypass-approvals-and-sandbox']
        : ['--sandbox', input.sandbox]),
    ];
    const js = fileURLToPath(new URL('../collector/cli.js', import.meta.url));
    const compiled = existsSync(js);
    const env = {
      ...process.env,
      CODEX_STATUS_CREATION: coordination?.creation ? '1' : '',
      CODEX_STATUS_FAST_IDENTITY: identity,
      CODEX_STATUS_METERED_UNTIL: meteredUntil?.toString() ?? '',
      CODEX_STATUS_DOT_PERMISSION: standaloneDotGuard
        ? 'standalone'
        : coordination?.dotPermission
          ? '1'
          : '',
      CODEX_STATUS_REPORTING: coordination?.reporting ?? '',
      CODEX_STATUS_REPORT_TARGET: coordination?.workerReport
        ? JSON.stringify(coordination.workerReport)
        : '',
      CODEX_STATUS_ASSIGNED_GROUP: coordination?.group ?? '',
      COLLECTOR_ID: this.config.collectorId,
      COLLECTOR_TOKEN: this.config.collectorToken,
      SPOOL_PATH: this.config.spoolPath,
      MACHINE_NAME: this.config.machine,
      DASHBOARD_URL: this.config.backendUrl,
    };
    for (const key of Object.keys(env))
      if (/^(VIEWER_|SESSION_SECRET|CF_|COLLECTOR_TOKENS)/.test(key))
        delete env[key as keyof typeof env];
    let child: ChildProcess;
    try {
      child = fork(compiled ? js : js.replace(/\.js$/, '.ts'), args, {
        env,
        execArgv: compiled ? [] : ['--import', 'tsx'],
        stdio: ['pipe', 'ignore', 'pipe', 'ipc'],
      });
    } catch {
      record.status = 'failed';
      this.saveTerminal(record, saveOutcome);
      this.changed();
      return record;
    }
    this.children.add(child);
    let nativeRequestAuthorized = false;
    let stopped = false;
    let diagnostic = '',
      diagnosticOverflow = false;
    child.stderr?.on('data', (chunk: Buffer) => {
      if (diagnosticOverflow) return;
      diagnostic += chunk.toString();
      if (Buffer.byteLength(diagnostic) > 1024 * 1024) {
        diagnostic = '';
        diagnosticOverflow = true;
      }
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(prompt);
    let startedAt: number | undefined;
    child.on('message', (message: unknown) => {
      if (
        message &&
        typeof message === 'object' &&
        'type' in message &&
        'taskId' in message &&
        message.taskId === record.taskId
      ) {
        if (record.turnMetrics && message.type === 'selection-withheld' && !record.turnStarted) {
          record.turnMetrics.withheld = true;
          const reason = launchBlocker.safeParse('reason' in message ? message.reason : null);
          if (reason.success) record.turnMetrics.blocker = reason.data;
          this.save(record);
        }
        if (record.standaloneDot && record.turnMetrics && input.serviceTier) {
          if (
            message.type === 'fast-accepted' &&
            input.serviceTier === 'fast' &&
            record.turnStarted
          ) {
            record.turnMetrics.fastAccepted = true;
            this.save(record);
          }
          if (message.type === 'tier-refused' && 'reason' in message) {
            const refusal = tierRefusal.safeParse(message.reason);
            if (refusal.success) {
              record.turnMetrics[input.serviceTier === 'fast' ? 'fastRefusal' : 'standardRefusal'] =
                refusal.data;
              this.save(record);
            }
          }
        }
        if (record.turnMetrics && message.type === 'retry-turn') {
          delete record.completionObserved;
          delete record.turnMetrics.runMs;
          delete record.turnMetrics.rerouted;
          this.save(record);
        }
        if (
          message.type === 'rerouted' &&
          record.turnMetrics &&
          'from' in message &&
          'to' in message
        ) {
          record.turnMetrics.rerouted = {
            from: publicSetting(message.from),
            to: publicSetting(message.to),
          };
          this.save(record);
        }
        if (message.type === 'completed-native-turn') {
          if (record.turnMetrics && startedAt !== undefined)
            record.turnMetrics.runMs = Math.round(performance.now() - startedAt);
          if (standalone && 'finalReply' in message && message.finalReply)
            this.store.db
              .prepare('UPDATE dot_session_turns SET reply=? WHERE execution=?')
              .run(JSON.stringify(message.finalReply), record.id);
          record.completionObserved = true;
          this.save(record);
        }
        if (message.type === 'maintenance-gate' && coordination?.authorizeMaintenance) {
          let ok = true;
          try {
            coordination.authorizeMaintenance();
            nativeRequestAuthorized = true;
          } catch {
            ok = false;
          }
          if (child.connected)
            child.send({ type: 'creation-result', phase: 'compact', ok }, () => {});
        }
        if (message.type === 'usage' && 'usage' in message) {
          record.usage = message.usage as ExecutionRecord['usage'];
          this.save(record);
        }
        if (
          message.type === 'creation-gate' &&
          'phase' in message &&
          typeof message.phase === 'string' &&
          'threadId' in message &&
          coordination?.creation
        ) {
          let issue: string | undefined;
          try {
            coordination.creation.gate(
              message.phase,
              typeof message.threadId === 'string' ? message.threadId : null,
              record,
            );
            if (message.phase === 'work') nativeRequestAuthorized = true;
          } catch (e) {
            issue = e instanceof Error ? e.message : 'Creation setup failed.';
          }
          if (child.connected)
            child.send(
              { type: 'creation-result', phase: message.phase, ok: !issue, issue },
              () => {},
            );
        }
      }
      if (message && typeof message === 'object' && 'type' in message && message.type === 'stopped')
        stopped = true;
      if (
        message &&
        typeof message === 'object' &&
        'type' in message &&
        message.type === 'stoppable'
      ) {
        this.controls.set(record.id, { child, record, questions: new Map() });
        this.changed();
      }
      if (
        message &&
        typeof message === 'object' &&
        'taskId' in message &&
        message.taskId === record.taskId &&
        'type' in message
      ) {
        const control = this.controls.get(record.id);
        if (
          control &&
          (message.type === 'completed-native-turn' || message.type === 'turn-closed')
        ) {
          delete control.turnId;
          // The runner may still be flushing output. Retire the controls now,
          // before a late question-closed can create a decision receipt.
          for (const q of control.questions.values()) q.finish?.(false);
          control.questions.clear();
          this.changed();
        }
        if (control?.turnId && message.type === 'question' && 'prompt' in message) {
          const prompt = message.prompt as QuestionPrompt;
          control.questions.set(prompt.token, { prompt });
          if (standalone) {
            record.unconfirmedQuestions = (record.unconfirmedQuestions ?? 0) + 1;
            this.save(record);
            sessionNotice(this.store.db, record.id, 'question');
          }
          this.changed();
        }
        if (control && 'token' in message && typeof message.token === 'string') {
          const question = control.questions.get(message.token);
          if (question && message.type === 'question-closed') {
            control.questions.delete(message.token);
            const accepted =
              (!record.stopRequested || !!control.stoppingTurn) &&
              'answered' in message &&
              message.answered === true;
            if (accepted && record.unconfirmedQuestions) {
              record.unconfirmedQuestions--;
              this.save(record);
            }
            question.finish?.(accepted);
            this.changed();
          } else if (message.type === 'answer-error') question?.finish?.(false);
        }
      }
      if (
        message &&
        typeof message === 'object' &&
        'type' in message &&
        message.type === 'session' &&
        'taskId' in message &&
        message.taskId === record.taskId &&
        'id' in message &&
        typeof message.id === 'string' &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(message.id) &&
        (!input.sessionId || input.sessionId === message.id)
      ) {
        record.sessionId = message.id;
        if (
          record.turnMetrics &&
          'resolved' in message &&
          message.resolved &&
          typeof message.resolved === 'object'
        ) {
          const resolved = message.resolved as Record<string, unknown>;
          record.turnMetrics.thread = {
            model: publicSetting(resolved.model) ?? undefined,
            reasoningEffort: publicSetting(resolved.reasoningEffort) ?? undefined,
            serviceTier: publicSetting(resolved.serviceTier) ?? undefined,
          };
        }
        if ('model' in message && typeof message.model === 'string') record.model = message.model;
        if ('reasoningEffort' in message && typeof message.reasoningEffort === 'string')
          record.reasoningEffort = message.reasoningEffort;
        this.save(record);
      }
      if (
        message &&
        typeof message === 'object' &&
        'type' in message &&
        (message.type === 'steered' || message.type === 'steer-error') &&
        'steerId' in message
      ) {
        const control = this.controls.get(record.id);
        if (control?.steering && control.steering === message.steerId) {
          if (message.type === 'steered') control.steerResolve?.();
          else control.steerReject?.(new Error('Codex could not accept live input'));
        }
      }
      if (
        message &&
        typeof message === 'object' &&
        'type' in message &&
        message.type === 'turn' &&
        'taskId' in message &&
        message.taskId === record.taskId &&
        'turnId' in message &&
        typeof message.turnId === 'string'
      ) {
        const control = this.controls.get(record.id);
        if (control && coordination?.reporting !== 'compact') control.turnId = message.turnId;
        this.changed();
      }
      if (
        message &&
        typeof message === 'object' &&
        'type' in message &&
        message.type === 'task' &&
        'id' in message &&
        typeof message.id === 'string'
      ) {
        record.taskId = message.id;
        record.status = 'starting';
        this.save(record);
      }
      if (
        message &&
        typeof message === 'object' &&
        'type' in message &&
        message.type === 'started' &&
        'id' in message &&
        message.id === record.taskId
      ) {
        startedAt ??= performance.now();
        if (record.turnMetrics)
          record.turnMetrics.submitted = {
            model: input.model,
            reasoningEffort: input.reasoningEffort,
            serviceTier: input.serviceTier,
          };
        if (
          record.standaloneDot &&
          record.turnMetrics &&
          'serviceTierForTurn' in message &&
          (message.serviceTierForTurn === 'priority' || message.serviceTierForTurn === 'default')
        )
          record.turnMetrics.serviceTierForTurn = message.serviceTierForTurn;
        record.turnStarted = true;
        record.status = 'running';
        this.save(record);
      }
    });
    let settled = false;
    const finish = (code: number | null, spawnFailed = false) => {
      if (settled) return;
      settled = true;
      this.children.delete(child);
      for (const q of this.controls.get(record.id)?.questions.values() ?? []) q.finish?.(false);
      this.controls.delete(record.id);
      if (coordination && code === 75 && !record.taskId && !record.turnStarted) {
        // The collector lost its atomic attach race before creating any task or starting a turn.
        this.store.db
          .prepare('DELETE FROM executions WHERE id=? AND digest=?')
          .run(record.id, digest);
        this.changed();
        return;
      }
      record.exitCode = code;
      record.status = stopped
        ? 'stopped'
        : code === null
          ? spawnFailed
            ? 'failed'
            : 'unknown'
          : code === 0
            ? 'ended'
            : 'failed';
      if (code !== 0 && !stopped)
        record.error = diagnosticOverflow
          ? 'Startup diagnostic exceeded its size limit. Check the service machine.'
          : redact(diagnostic).slice(-4000) ||
            'Codex could not start. Check its login and project directory on the service machine.';
      if (nativeRequestAuthorized && !record.completionObserved) record.status = 'unknown';
      this.saveTerminal(record, saveOutcome);
      this.changed();
    };
    child.on('error', () => finish(null, child.pid === undefined));
    child.on('close', finish);
    return record;
  }
  detach() {
    for (const child of this.children) {
      child.removeAllListeners('message');
      child.removeAllListeners('close');
      child.removeAllListeners('error');
      child.on('error', () => {});
      if (child.connected) child.disconnect();
      child.unref();
    }
    this.children.clear();
    for (const control of this.controls.values())
      for (const q of control.questions.values()) q.finish?.(false);
    this.controls.clear();
  }
}
