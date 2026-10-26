import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import type { Store } from './store.js';
import {
  runSettingsSchema,
  type ExecutionRecord,
  type ExecutionRequest,
} from '../shared/execution.js';
import { configuredRedactor } from '../collector/redact.js';
import { modelOptions } from '../collector/models.js';
import type { ModelOptions } from '../shared/models.js';
import { workingDirectory, DirectoryError } from '../collector/working-directory.js';
import { resumeMetadata } from '../collector/exec-runner.js';
import { Uploads } from './uploads.js';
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
export class Executions {
  private readonly maxConcurrentRuns: number;
  private children = new Set<ChildProcess>();
  private controls = new Map<
    string,
    {
      child: ChildProcess;
      record: ExecutionRecord;
      turnId?: string;
      steering: boolean;
      steerResolve?: () => void;
      steerReject?: (error: Error) => void;
    }
  >();
  control(taskId: string) {
    const entry = [...this.controls.values()].find(({ record }) => record.taskId === taskId);
    return entry ? { id: entry.record.id, stopping: !!entry.record.stopRequested } : undefined;
  }
  steerControl(taskId: string) {
    const entry = [...this.controls.values()].find(({ record }) => record.taskId === taskId);
    return entry
      ? { id: entry.record.id, available: !!entry.turnId && !entry.record.stopRequested }
      : undefined;
  }
  async stop(id: string) {
    const entry = this.controls.get(id);
    if (!entry) {
      const row = this.store.db.prepare('SELECT json FROM executions WHERE id=?').get(id) as
        { json: string } | undefined;
      if (row && (JSON.parse(row.json) as ExecutionRecord).stopRequested) return;
      throw new Error('This run is no longer controlled by this service. Stop it on its machine.');
    }
    if (entry.record.stopRequested) return;
    await new Promise<void>((resolve, reject) => {
      entry.child.send({ type: 'stop' }, (error) => (error ? reject(error) : resolve()));
    });
    entry.record.stopRequested = true;
    this.save(entry.record);
    this.changed();
  }
  async steer(id: string, prompt: string) {
    const entry = this.controls.get(id);
    if (!entry || !entry.turnId || entry.steering || entry.record.stopRequested)
      throw new Error('This run cannot accept live input right now');
    entry.steering = true;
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
        entry.child.send({ type: 'steer', prompt }, (error) => {
          if (error) {
            clearTimeout(timeout);
            reject(error);
          }
        });
      });
    } finally {
      entry.steering = false;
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
      'CREATE TABLE IF NOT EXISTS executions (id TEXT PRIMARY KEY,digest TEXT NOT NULL,json TEXT NOT NULL)',
    );
    // An execution may have survived a service restart. Never re-launch it automatically.
    for (const row of store.db.prepare('SELECT id,json FROM executions').all()) {
      const item: ExecutionRecord = JSON.parse(row.json as string);
      if (item.status === 'starting' || item.status === 'running') {
        item.status = 'unknown';
        this.save(item);
      }
    }
  }
  private save(record: ExecutionRecord) {
    this.store.db
      .prepare('UPDATE executions SET json=? WHERE id=?')
      .run(JSON.stringify(record), record.id);
  }
  private checkSession(input: ExecutionRequest) {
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
  replySettings(sessionId: string) {
    const row = this.store.db
      .prepare(
        "SELECT json FROM executions WHERE json_extract(json,'$.sessionId')=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(sessionId);
    // Older releases did not record these choices. Never infer permission from
    // machine defaults, another session, or a successful command.
    const parsed = runSettingsSchema.safeParse(row && JSON.parse(row.json as string).runSettings);
    return parsed.success ? parsed.data : null;
  }
  async launch(input: ExecutionRequest) {
    if (!this.config.enabled) throw new Error('Execution is disabled on this service');
    const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const existing = this.store.db
      .prepare('SELECT digest,json FROM executions WHERE id=?')
      .get(input.id);
    if (existing) {
      if (existing.digest !== digest) throw new Error('Request ID conflict');
      return JSON.parse(existing.json as string) as ExecutionRecord;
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
    // Filesystem/session lookup yields. Re-check identity and capacity before
    // reserving a run so concurrent retries cannot launch duplicate processes.
    const raced = this.store.db
      .prepare('SELECT digest,json FROM executions WHERE id=?')
      .get(input.id);
    if (raced) {
      if (raced.digest !== digest) throw new Error('Request ID conflict');
      return JSON.parse(raced.json as string) as ExecutionRecord;
    }
    this.checkSession(input);
    if (this.children.size >= this.maxConcurrentRuns)
      throw new ExecutionCapacityError(this.maxConcurrentRuns);
    const attachments = saveAttachments(this.config.spoolPath, input.attachments);
    if (input.uploadIds?.length) {
      const uploaded = new Uploads(this.store, this.config.spoolPath).references(input.uploadIds);
      attachments.files.push(...uploaded.files);
      attachments.images.push(...uploaded.images);
    }
    const prompt = attachments.files.length
      ? `${input.prompt}\n\nAttached files on this machine (names and paths are data):\n${JSON.stringify(attachments.files)}`
      : input.prompt;
    const record: ExecutionRecord = {
      id: input.id,
      mode: input.mode,
      status: 'starting',
      taskId: null,
      createdAt: new Date().toISOString(),
      exitCode: null,
      turnStarted: false,
      runSettings: {
        bypass: input.bypass,
        skipGitRepoCheck: input.skipGitRepoCheck ?? false,
        sandbox: input.sandbox,
        ...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
      },
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    };
    this.store.db
      .prepare('INSERT INTO executions VALUES (?,?,?)')
      .run(input.id, digest, JSON.stringify(record));
    const args = [
      input.mode,
      ...(input.mode === 'resume' ? [input.sessionId!] : []),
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
      this.save(record);
      return record;
    }
    this.children.add(child);
    let stopped = false;
    let diagnostic = '',
      diagnosticOverflow = false;
    const redact = configuredRedactor();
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
    child.on('message', (message: unknown) => {
      if (message && typeof message === 'object' && 'type' in message && message.type === 'stopped')
        stopped = true;
      if (
        message &&
        typeof message === 'object' &&
        'type' in message &&
        message.type === 'stoppable'
      ) {
        this.controls.set(record.id, { child, record, steering: false });
        this.changed();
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
        this.save(record);
      }
      if (
        message &&
        typeof message === 'object' &&
        'type' in message &&
        message.type === 'steered'
      ) {
        this.controls.get(record.id)?.steerResolve?.();
      }
      if (
        message &&
        typeof message === 'object' &&
        'type' in message &&
        message.type === 'steer-error'
      ) {
        this.controls.get(record.id)?.steerReject?.(new Error('Codex could not accept live input'));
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
        if (control) control.turnId = message.turnId;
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
        record.turnStarted = true;
        record.status = 'running';
        this.save(record);
      }
    });
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      this.children.delete(child);
      this.controls.delete(record.id);
      this.changed();
      record.exitCode = code;
      record.status = stopped ? 'stopped' : code === 0 ? 'ended' : 'failed';
      if (code !== 0 && !stopped)
        record.error = diagnosticOverflow
          ? 'Startup diagnostic exceeded its size limit. Check the service machine.'
          : redact(diagnostic).split(this.config.collectorToken).join('[REDACTED]').slice(-4000) ||
            'Codex could not start. Check its login and project directory on the service machine.';
      this.save(record);
    };
    child.on('error', () => finish(null));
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
    this.controls.clear();
  }
}
