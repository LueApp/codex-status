import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import { ExecAdapter, boundedLines } from './adapter.js';
import { CatalogRpc, codexEnvironment } from './app-server.js';
import { sanitize } from './redact.js';
import { Spool } from './spool.js';
import { monitoredPrompt } from './progress-instructions.js';
import { takeModelFlag, requestedModelSettings } from './model-flags.js';
import { SessionSettingsReader } from './session-settings.js';
import { directoryChoice, resumeDirectory } from './resume-directory.js';
import type { EventData } from '../shared/events.js';
import { sessionTitle } from '../shared/titles.js';

const bypassFlag = '--dangerously-bypass-approvals-and-sandbox';
export function execArguments(cwd: string, flags: string[], sessionId?: string) {
  if (
    flags.some((flag) =>
      /^(?:--json|--color|--cd|--remote|--remote-auth-token-env)(?:=|$)|^-C/.test(flag),
    ) ||
    flags.includes('resume') ||
    flags.includes('review')
  )
    throw new Error(
      'Use wrapper new/resume and --cwd; JSON and prompt transport flags are managed automatically',
    );
  if (sessionId) z.string().uuid().parse(sessionId);
  const bypass = flags.includes(bypassFlag);
  const skipGit = flags.includes('--skip-git-repo-check');
  const { model, rest } = takeModelFlag(flags);
  const images: string[] = [];
  const parentFlags = rest.filter((flag, index) => {
    if (flag === '--image') {
      if (!rest[index + 1]) throw new Error('Image path required');
      images.push('--image', rest[index + 1]);
      return false;
    }
    return rest[index - 1] !== '--image';
  });
  const common = [
    'exec',
    '--color',
    'never',
    '-C',
    cwd,
    ...parentFlags.filter((flag) => flag !== bypassFlag && flag !== '--skip-git-repo-check'),
  ];
  // Resume has its own --json and bypass options in the installed CLI. Parent-only
  // settings (such as --sandbox and --profile) stay before the resume subcommand.
  return [
    ...common,
    ...(sessionId ? ['resume'] : []),
    ...images,
    ...(model ? ['--model', model] : []),
    '--json',
    ...(bypass ? [bypassFlag] : []),
    ...(skipGit ? ['--skip-git-repo-check'] : []),
    ...(sessionId ? [sessionId] : []),
    '-',
  ];
}

export async function resumeMetadata(sessionId: string, spoolPath?: string) {
  z.string().uuid().parse(sessionId);
  const rpc = new CatalogRpc();
  try {
    await rpc.connect();
    const result = await rpc.request('thread/read', { threadId: sessionId, includeTurns: false });
    const thread = result?.thread;
    if (thread?.id !== sessionId || typeof thread.cwd !== 'string' || !thread.cwd)
      throw new Error('Saved session metadata is unavailable');
    return {
      id: sessionId,
      cwd: resolve(
        resumeDirectory(
          thread.cwd,
          new SessionSettingsReader().read(thread),
          directoryChoice(spoolPath, sessionId),
        ),
      ),
      title: sessionTitle(thread.name, thread.preview),
    };
  } finally {
    rpc.close();
  }
}

export async function runExec(options: {
  spool: Spool;
  cwd: string;
  flags: string[];
  sessionId?: string;
  prompt: string;
  data: Extract<EventData, { kind: 'created' }>;
  redact: (s: string) => string;
  captureOutput: boolean;
  maxOutput: number;
  requestProgress?: boolean;
}) {
  const { spool, cwd, flags, sessionId, prompt, data, redact } = options;
  const requestProgress = options.requestProgress ?? true;
  const planRunId = requestProgress ? randomUUID() : undefined;
  let codexVersion: string | undefined;
  try {
    const version = execFileSync('codex', ['--version'], {
      env: codexEnvironment(),
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 4096,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (/^codex-cli \d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version))
      codexVersion = version.slice(0, 100);
  } catch {
    /* Missing version information does not invent an interface version. */
  }
  const runAt = Date.now();
  const settings = requestedModelSettings(flags);
  const argv = execArguments(cwd, flags, sessionId);
  const metadata = sanitize(
    { ...data, progressRequested: requestProgress, workingDirectory: cwd, codexVersion },
    redact,
  );
  const id = sessionId ? spool.attach(sessionId, metadata) : spool.start(metadata);
  console.log(`Monitoring task ${id}`);
  if (process.send && process.connected) process.send({ type: 'task', id }, () => {});
  const emit = (event: EventData) => spool.enqueue(id, sanitize(event, redact));
  emit({ kind: 'settings', settings });
  const settingsRpc = new CatalogRpc(),
    settingsReader = new SessionSettingsReader();
  let threadId: string | null = null,
    readingSettings: Promise<void> | null = null,
    settingsReadAt = 0;
  const readSettings = async () => {
    if (!threadId) return;
    try {
      await settingsRpc.connect();
      const result = await settingsRpc.request('thread/read', { threadId, includeTurns: false });
      const observed = settingsReader.read(result?.thread, runAt);
      if (observed && JSON.stringify(observed) !== JSON.stringify(settings.observed)) {
        settings.observed = observed;
        emit({ kind: 'settings', settings });
      }
    } catch {
      /* Requested settings remain visible; unknown effective settings stay unknown. */
    }
  };
  emit({
    kind: 'notice',
    text: requestProgress
      ? 'Codex Status requested a native plan or structured-message fallback, plus progress updates.'
      : 'Automatic plan and progress instructions are disabled for this run.',
  });
  const adapter = new ExecAdapter(options.captureOutput, options.maxOutput, planRunId);
  const child = spawn('codex', argv, {
    cwd,
    env: codexEnvironment(),
    stdio: ['pipe', 'pipe', 'inherit'],
    detached: process.platform !== 'win32',
  });
  let interrupted = false,
    sawPlan = false;
  let forceStop: ReturnType<typeof setTimeout> | undefined;
  let exited = false;
  let stopRequested = false;
  const signalRun = (signal: NodeJS.Signals) => {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  };
  const interrupt = () => {
    if (interrupted || exited) return;
    interrupted = true;
    signalRun('SIGTERM');
    forceStop = setTimeout(() => signalRun('SIGKILL'), 5000);
    forceStop.unref();
  };
  const control = (message: unknown) => {
    if (message && typeof message === 'object' && 'type' in message && message.type === 'stop') {
      if (exited || stopRequested) return;
      stopRequested = true;
      emit({ kind: 'notice', text: 'Stop requested from the dashboard.' });
      interrupt();
    }
  };
  process.on('message', control);
  if (process.send && process.connected) process.send({ type: 'stoppable' }, () => {});
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const lease = setInterval(() => spool.lease(id), 5000);
  const exit = new Promise<number | null>((resolveExit) => {
    child.once('error', () => resolveExit(null));
    child.once('close', (code) => {
      exited = true;
      clearTimeout(forceStop);
      resolveExit(code);
    });
  });
  child.stdin.on('error', () => {});
  child.stdin.end(monitoredPrompt(prompt, requestProgress, planRunId));
  try {
    for await (const line of boundedLines(child.stdout)) {
      if (line === null) {
        emit({ kind: 'notice', text: 'An event exceeded the 1 MiB JSONL limit and was omitted.' });
        continue;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        emit({ kind: 'notice', text: 'An invalid JSONL event was omitted.' });
        continue;
      }
      for (const event of adapter.parse(raw, redact)) {
        if (event.kind === 'thread') {
          if (sessionId && event.threadId !== sessionId) {
            child.kill('SIGTERM');
            throw new Error('Codex resumed a different session than requested');
          }
          console.log(`Codex session ${event.threadId}`);
          threadId = event.threadId;
          spool.rememberDirectory(threadId, cwd);
          if (process.send && process.connected)
            process.send({ type: 'session', taskId: id, id: threadId }, () => {});
        }
        if (event.kind === 'plan' && event.milestones.length) sawPlan = true;
        if (event.kind === 'started' && process.send && process.connected)
          process.send({ type: 'started', id }, () => {});
        emit(
          event.kind === 'started'
            ? {
                ...event,
                request: redact(prompt).slice(0, 8000),
                progressRequested: requestProgress,
                workingDirectory: cwd,
                project: data.project,
                codexVersion,
              }
            : event,
        );
        if (threadId && !readingSettings && Date.now() - settingsReadAt > 3000) {
          settingsReadAt = Date.now();
          readingSettings = readSettings().finally(() => {
            readingSettings = null;
          });
        }
        if (event.kind === 'progress') console.log(event.text);
      }
    }
    const code = await exit;
    await readingSettings;
    await readSettings();
    if (requestProgress && !sawPlan)
      emit({
        kind: 'notice',
        text: 'A structured plan was requested, but Codex did not emit one. Milestones are unavailable for this run.',
      });
    emit({ kind: 'run-ended', exitCode: code, interrupted, stopped: stopRequested });
    if (stopRequested && process.send && process.connected)
      process.send({ type: 'stopped' }, () => {});
    process.exitCode = code ?? 1;
  } finally {
    await readingSettings;
    settingsRpc.close();
    clearInterval(lease);
    clearTimeout(forceStop);
    process.off('message', control);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
  console.log(
    'Run ended. Collector daemon delivers queued events; overall completion requires an explicit local report.',
  );
}
