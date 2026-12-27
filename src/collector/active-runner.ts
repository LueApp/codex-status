import {
  TierRequestError,
  fastIdentity,
  readSelection,
  selectSettings,
  standardOnly,
  selectionPolicy,
  turnSpeed,
  turnTier,
} from './dot-models.js';
import { checkHelper, enrolledHelper, reportTool } from './coordination-helper.js';
import { shellWord } from '../shared/coordination.js';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { basename, dirname } from 'node:path';
import { RunQuestions } from './run-questions.js';
import { messageQuestionSchema, questionAnswer } from '../shared/questions.js';
import { ActiveSessionRpc, AppServerRejection, codexEnvironment } from './app-server.js';
import { sanitize } from './redact.js';
import { cleanReply, isFinalReply } from './dot-reply.js';
import { ExecutionUsage, SessionMetricsReader } from './session-metrics.js';
import { readActiveChildren } from './worker-activity.js';
import { Spool } from './spool.js';
import { monitoredPrompt } from './progress-instructions.js';
import { parsePlanReport } from './plan-report.js';
import { progressEvent } from './progress-event.js';
import { requestedModelSettings, takeModelFlag } from './model-flags.js';
import type { LaunchBlocker } from '../shared/execution.js';
import type { EventData } from '../shared/events.js';
import { sessionTitle, userPrompt } from '../shared/titles.js';
import { setTimeout as delay } from 'node:timers/promises';

const bypassFlag = '--dangerously-bypass-approvals-and-sandbox';
const maxTurnRetries = 5;
const textInput = (text: string) => ({ type: 'text', text, text_elements: [] });

function settingsFromFlags(flags: string[]) {
  const { model } = takeModelFlag(flags);
  let effort: string | undefined;
  let sandbox: 'read-only' | 'workspace-write' | 'danger-full-access' = 'workspace-write';
  const bypass = flags.includes(bypassFlag);
  if (bypass) sandbox = 'danger-full-access';
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === '--sandbox' && ['read-only', 'workspace-write'].includes(flags[i + 1] ?? ''))
      sandbox = flags[++i] as 'read-only' | 'workspace-write';
    else if (flag === '-c' || flag === '--config') {
      const assignment = flags[++i] ?? '';
      const [key, ...parts] = assignment.split('=');
      if (key === 'model_reasoning_effort' && parts.length) {
        try {
          effort = JSON.parse(parts.join('='));
        } catch {
          effort = parts.join('=').replace(/^['"]|['"]$/g, '');
        }
      }
    } else if (flag.startsWith('--sandbox=')) {
      const value = flag.slice(10);
      if (value === 'read-only' || value === 'workspace-write') sandbox = value;
    } else if (flag.startsWith('--reasoning-effort=')) effort = flag.slice(18);
  }
  const allowed = new Set<number>();
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i];
    if ([bypassFlag, '--skip-git-repo-check'].includes(f)) allowed.add(i);
    else if (
      f === '--sandbox' ||
      f === '--reasoning-effort' ||
      f === '-m' ||
      f === '--model' ||
      f === '-c' ||
      f === '--config' ||
      f === '--image'
    ) {
      allowed.add(i);
      if (i + 1 < flags.length) allowed.add(++i);
    } else if (
      f.startsWith('--sandbox=') ||
      f.startsWith('--reasoning-effort=') ||
      f.startsWith('--model=') ||
      f.startsWith('--config=') ||
      f.startsWith('-m') ||
      f.startsWith('-c')
    )
      allowed.add(i);
  }
  const unsupported = flags.filter((_f, i) => !allowed.has(i));
  if (unsupported.length)
    throw new Error(
      `App Server runs do not support these exec flags yet: ${unsupported.slice(0, 4).join(' ')}`,
    );
  return { model, effort, sandbox, bypass, requested: requestedModelSettings(flags) };
}

function appServerEvent(
  method: string,
  p: any,
  redact: (s: string) => string,
  planRunId: string | undefined,
  captureOutput: boolean,
  maxOutput: number,
): EventData[] {
  const str = (v: unknown, max = 8000) => (typeof v === 'string' ? redact(v).slice(0, max) : '');
  if (method === 'item/completed' || method === 'item/started') {
    const item = p.item;
    if (!item || typeof item !== 'object') return [];
    if (item.type === 'agentMessage' && method === 'item/completed') {
      if (item.delivery === 'async' && item.questions?.length) {
        const parsed = messageQuestionSchema.safeParse({
          itemId: item.id,
          questions: item.questions,
        });
        if (parsed.success)
          return [
            {
              ...progressEvent(typeof item.text === 'string' ? item.text : '', redact),
              messageQuestion: parsed.data,
            },
          ];
      }
      if (planRunId) {
        const report = parsePlanReport(item.text, planRunId);
        if (report && !report.invalid) {
          const events: EventData[] = [
            {
              kind: 'plan',
              source: 'message',
              milestones: report.milestones.map((m) => ({
                text: redact(m.text).slice(0, 500),
                completed: m.completed,
              })),
            },
          ];
          if (report.remainingText) events.push(progressEvent(report.remainingText, redact));
          return events;
        }
      }
      return [progressEvent(typeof item.text === 'string' ? item.text : '', redact)];
    }
    if (item.type === 'userMessage' && method === 'item/started') {
      const text = Array.isArray(item.content)
        ? item.content
            .filter((x: any) => x.type === 'text')
            .map((x: any) => x.text)
            .join('\n')
        : '';
      return text ? [{ kind: 'user-message', text: str(userPrompt(text)) }] : [];
    }
    if (item.type === 'commandExecution')
      return [
        {
          kind: 'command',
          itemId: str(item.id, 500),
          command: str(item.command, 4000),
          output: captureOutput ? str(item.aggregatedOutput, maxOutput) : '',
          truncated:
            typeof item.aggregatedOutput === 'string' &&
            item.aggregatedOutput.length > (captureOutput ? maxOutput : 0),
          status: str(item.status, 500),
          exitCode: Number.isInteger(item.exitCode) ? item.exitCode : null,
        },
      ];
    if (item.type === 'fileChange')
      return [
        {
          kind: 'files',
          status: str(item.status, 500),
          changes: Array.isArray(item.changes)
            ? item.changes
                .slice(0, 100)
                .map((x: any) => ({ path: str(x.path, 500), kind: str(x.kind, 500) }))
            : [],
        },
      ];
    if (item.type === 'plan' && typeof item.text === 'string') {
      try {
        const parsed = JSON.parse(item.text);
        const items = parsed.items ?? parsed.plan ?? parsed;
        if (
          Array.isArray(items) &&
          items.length &&
          items.every((x: any) => typeof x.text === 'string' && typeof x.completed === 'boolean')
        )
          return [
            {
              kind: 'plan',
              milestones: items
                .slice(0, 50)
                .map((x: any) => ({ text: str(x.text, 500), completed: x.completed })),
            },
          ];
      } catch {
        /* Plan prose is not promoted to structured milestones. */
      }
    }
  }
  if (method === 'turn/completed') {
    const turn = p.turn ?? {};
    const failed = turn.status === 'failed';
    return [
      {
        kind: 'turn-ended',
        failed,
        ...(failed ? { message: str(turn.error?.message) || 'Codex turn failed' } : {}),
      },
    ];
  }
  if (method === 'turn/plan/updated' && Array.isArray(p.plan)) {
    return [
      {
        kind: 'plan',
        milestones: p.plan
          .slice(0, 50)
          .map((step: any) => ({
            text: str(step.step, 500),
            completed: step.status === 'completed',
          }))
          .filter((step: any) => step.text),
      },
    ];
  }
  if (method === 'error') {
    const text = str(p.error?.message) || str(p.message) || 'Codex reported an error';
    return [{ kind: p.willRetry === true ? 'notice' : 'error', text }];
  }
  return [];
}

export async function runActive(options: {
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
  const { spool, cwd, flags, sessionId, data, redact } = options;
  const reporting = process.env.CODEX_STATUS_REPORTING;
  const compact = reporting === 'compact';
  const brief = compact || reporting === 'review' || reporting === 'routine';
  const requestProgress = !brief && (options.requestProgress ?? true);
  const creating = process.env.CODEX_STATUS_CREATION === '1';
  let usage: ExecutionUsage | undefined;
  const planRunId = requestProgress ? randomUUID() : undefined;
  const runAt = Date.now();
  const settings = settingsFromFlags(flags);
  const modelSettings = settings.requested;
  let codexVersion = 'unknown';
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
    /* Runtime version is unavailable; do not infer it. */
  }
  const metadata = sanitize(
    { ...data, progressRequested: requestProgress, workingDirectory: cwd, codexVersion },
    redact,
  );
  const taskId = sessionId ? spool.attach(sessionId, metadata) : spool.start(metadata);
  if (process.send && process.connected) process.send({ type: 'task', id: taskId }, () => {});
  const emit = (event: EventData) => spool.enqueue(taskId, sanitize(event, redact));
  emit({ kind: 'settings', settings: modelSettings });
  emit({
    kind: 'notice',
    text: requestProgress
      ? 'Codex Status requested a native plan or structured-message fallback, plus progress updates.'
      : 'Automatic plan and progress instructions are disabled for this run.',
  });

  if (!flags.includes('--skip-git-repo-check')) {
    try {
      execFileSync('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'], {
        env: codexEnvironment(),
        stdio: 'ignore',
        timeout: 5000,
      });
    } catch {
      const message = 'Not inside a trusted directory and --skip-git-repo-check was not specified.';
      emit({ kind: 'error', text: message });
      emit({ kind: 'run-ended', exitCode: 1, interrupted: true });
      process.stderr.write(`${message}\n`);
      process.exitCode = 1;
      return;
    }
  }

  const lease = setInterval(() => spool.lease(taskId), 5000);
  const rpc = new ActiveSessionRpc();
  let threadId: string | null = null;
  const standaloneDot = process.env.CODEX_STATUS_DOT_PERMISSION === 'standalone';
  const ordinary =
    standaloneDot &&
    standardOnly({
      serviceTier: modelSettings.requestedServiceTier ?? undefined,
      model: settings.model,
      reasoningEffort: settings.effort,
    });
  const meteredUntil =
    standaloneDot && process.env.CODEX_STATUS_METERED_UNTIL
      ? Number(process.env.CODEX_STATUS_METERED_UNTIL)
      : undefined;
  let finalReply: { text: string; truncated: boolean } | undefined;
  let turnId: string | null = null;
  let stopped = false;
  let stopRequested = false;
  let stoppingTurn: string | undefined;
  let interrupted = false;
  let resolveTurn: ((result: any) => void) | undefined;
  let askedForInput = false;
  const questions = new RunQuestions(rpc, redact, (message) => {
    if (message.type === 'question') {
      askedForInput = true;
      emit({
        kind: 'notice',
        attention: true,
        text: ('Codex asked: ' + message.prompt.questions.map((q) => q.question).join(' ')).slice(
          0,
          8000,
        ),
      });
    } else if (message.answered)
      emit({
        kind: 'notice',
        attention: true,
        text: 'Answer sent to Codex in this turn.',
        answeredItemId: message.itemId,
      });
    if (process.connected) process.send?.({ ...message, taskId }, () => {});
  });
  const parentDisconnected = () => questions.clear(true);
  if (process.connected && process.send) {
    rpc.onQuestion = (id, params) =>
      !!process.connected && !stopRequested && questions.open(id, params, threadId, turnId);
    process.once('disconnect', parentDisconnected);
  }
  let disconnected: string | undefined;
  rpc.onDisconnect = (message) => {
    disconnected = message;
    questions.clear();
    resolveTurn?.(null);
  };
  let started = false;
  let submittedSpeed: 'default' | 'priority' | undefined;
  // Match both pieces of App Server evidence, in either order. Neither proves
  // inference speed or how the provider billed this turn.
  let acknowledgedId: string | undefined, startedId: string | undefined;
  function confirmFast() {
    if (acknowledgedId && acknowledgedId === startedId && process.connected)
      process.send?.({ type: 'fast-accepted', taskId }, () => {});
  }
  function refuseTier(reason: 'request-rejected' | 'access-denied' | 'limit-reached') {
    if (process.connected) process.send?.({ type: 'tier-refused', taskId, reason }, () => {});
  }
  let sawPlan = false;
  let compactSent = false;
  let compactEvidence: string | null = null;
  let workerTimer: ReturnType<typeof setInterval> | undefined;
  let checkingWorkers = false;
  const checkWorkers = async () => {
    if (!threadId || checkingWorkers) return;
    checkingWorkers = true;
    const parent = threadId,
      at = Date.now();
    try {
      const children = await readActiveChildren(rpc, parent);
      spool.recordActiveChildren(taskId, parent, children, at);
    } catch {
      // Saved turn evidence remains available on older servers or disconnect.
    } finally {
      checkingWorkers = false;
    }
  };
  rpc.onNotification = (method, params) => {
    if (
      method === 'model/rerouted' &&
      threadId &&
      turnId &&
      params.threadId === threadId &&
      params.turnId === turnId &&
      process.connected
    ) {
      process.send?.(
        { type: 'rerouted', taskId, from: params.fromModel, to: params.toModel },
        () => {},
      );
    }
    if (
      !workerTimer &&
      threadId &&
      params.threadId === threadId &&
      ['item/started', 'item/completed'].includes(method) &&
      ['collabAgentToolCall', 'subAgentActivity'].includes(params.item?.type)
    ) {
      void checkWorkers();
      workerTimer = setInterval(checkWorkers, 20000);
    }
    if (
      compactSent &&
      threadId &&
      params.threadId === threadId &&
      turnId &&
      params.turnId === turnId &&
      (method === 'thread/compacted' ||
        (method === 'item/completed' && params.item?.type === 'contextCompaction'))
    )
      compactEvidence = turnId;
    if (
      method === 'thread/tokenUsage/updated' &&
      usage &&
      threadId &&
      params.threadId === threadId &&
      turnId &&
      params.turnId === turnId &&
      process.connected
    ) {
      process.send?.(
        { type: 'usage', taskId, usage: usage.update(params.tokenUsage?.total) },
        () => {},
      );
    }
    if (method === 'serverRequest/resolved') questions.resolved(params.requestId, params.threadId);
    if (
      method === 'thread/started' &&
      !creating &&
      params.thread?.id &&
      !threadId &&
      (!sessionId || params.thread.id === sessionId)
    ) {
      threadId = String(params.thread.id);
      if (process.send && process.connected)
        process.send({ type: 'session', taskId, id: threadId }, () => {});
      spool.rememberDirectory(threadId, cwd);
      emit({ kind: 'thread', threadId });
    }
    if (method === 'turn/started' && params.threadId === threadId && (!compact || compactSent)) {
      if (stoppingTurn) return;
      if (turnId !== params.turn?.id) finalReply = undefined;
      turnId = params.turn?.id ?? turnId;
      const firstTurn = !started;
      if (!started) {
        started = true;
        if (process.send && process.connected)
          process.send(
            { type: 'started', id: taskId, serviceTierForTurn: submittedSpeed },
            () => {},
          );
      }
      if (firstTurn && submittedSpeed === 'priority' && typeof turnId === 'string') {
        startedId = turnId;
        confirmFast();
      }
      if (process.send && process.connected && turnId)
        process.send({ type: 'turn', taskId, turnId }, () => {});
      if (stopRequested && turnId && !stopPromise) {
        stopPromise = rpc.request('turn/interrupt', { threadId, turnId }).then(
          () => {},
          () => {},
        );
      }
      if (firstTurn)
        emit({
          kind: 'started',
          turnId: turnId ?? undefined,
          request: redact(userPrompt(options.prompt)).slice(0, 8000),
          progressRequested: requestProgress,
          workingDirectory: cwd,
          project: data.project,
          codexVersion,
        });
      else if (turnId)
        emit({ kind: 'notice', retryTurnId: turnId, text: 'Codex started the retry.' });
    }
    // A resumed thread shares its dashboard task with earlier turns. Only a
    // final message from this exact native turn may cross the Dot bridge.
    if (
      standaloneDot &&
      method === 'item/completed' &&
      threadId &&
      params.threadId === threadId &&
      turnId &&
      params.turnId === turnId &&
      isFinalReply(params.item)
    ) {
      const report = planRunId && parsePlanReport(params.item.text, planRunId);
      const raw = report && !report.invalid ? report.remainingText : params.item.text;
      const text = cleanReply(raw || '', redact);
      finalReply = text ? { text, truncated: false } : undefined;
    }
    if (
      method === 'turn/completed' &&
      params.threadId === threadId &&
      (!turnId || !params.turn?.id || params.turn.id === turnId)
    ) {
      if (compact && !compactSent) return;
      if (stoppingTurn) {
        if (
          turnId !== stoppingTurn ||
          params.turn?.id !== stoppingTurn ||
          !['completed', 'failed', 'interrupted'].includes(params.turn.status)
        )
          return;
        stopped = params.turn.status === 'interrupted';
      }
      if (
        turnId &&
        params.turn?.id === turnId &&
        process.connected &&
        (!compact || compactEvidence === turnId || params.turn?.status === 'failed')
      )
        process.send?.(
          {
            type: 'completed-native-turn',
            taskId,
            ...(params.turn.status === 'completed' && finalReply ? { finalReply } : {}),
          },
          () => {},
        );
      questions.clear();
      turnId = null;
      if (process.connected) process.send?.({ type: 'turn-closed', taskId }, () => {});
      resolveTurn?.(params.turn);
    }
    if (method === 'error' && (submittedSpeed === 'priority' || (ordinary && submittedSpeed))) {
      emit({
        kind: params.willRetry === true ? 'notice' : 'error',
        text: 'Turn request reported an error. Check the original turn.',
      });
      return;
    }
    for (const event of appServerEvent(
      method,
      params,
      redact,
      planRunId,
      options.captureOutput,
      options.maxOutput,
    )) {
      // A failed attempt is not the end of the task when an automatic retry follows.
      if (event.kind === 'turn-ended') continue;
      if (event.kind === 'plan' && event.milestones.length) sawPlan = true;
      if (event.kind === 'progress' && event.messageQuestion) {
        if (
          params.threadId !== threadId ||
          params.turnId !== turnId ||
          !threadId ||
          !turnId ||
          stopRequested
        )
          continue;
        const { messageQuestion, ...progress } = event;
        if (process.connected && !questions.openMessage(messageQuestion, threadId, turnId)) {
          spool.enqueue(taskId, progress);
          continue;
        }
        // Validate the redacted copy against the spool's byte budget. Live choices retain their original values.
        const saved = messageQuestionSchema.safeParse(sanitize(messageQuestion, redact));
        spool.enqueue(
          taskId,
          saved.success ? { ...progress, messageQuestion: saved.data } : progress,
        );
      } else emit(event);
    }
  };
  let stopPromise: Promise<void> | undefined;
  // A disconnected or timed-out gate must never permit inference.
  const gate = async (phase: 'allocate' | 'enroll' | 'work' | 'compact') => {
    if (!creating && phase !== 'compact') return;
    if (!process.connected || stopRequested) throw new Error('Creation setup interrupted.');
    await new Promise<void>((resolve, reject) => {
      const finish = (issue?: string) => {
        clearTimeout(timer);
        process.off('message', reply);
        process.off('disconnect', closed);
        if (issue) reject(new Error(issue));
        else resolve();
      };
      const reply = (m: any) => {
        if (m?.type === 'creation-result' && m.phase === phase)
          finish(
            m.ok
              ? undefined
              : 'Coordination needs setup. ' + (m.issue || 'Creation authorization changed.'),
          );
      };
      const closed = () => finish('Creation connection closed before setup completed.');
      const timer = setTimeout(() => finish('Creation setup acknowledgement timed out.'), 15000);
      process.on('message', reply);
      process.once('disconnect', closed);
      process.send?.(
        {
          type: phase === 'compact' ? 'maintenance-gate' : 'creation-gate',
          phase,
          threadId,
          taskId,
        },
        (err) => {
          if (err) closed();
        },
      );
    });
  };
  const control = (message: unknown) => {
    if (!message || typeof message !== 'object') return;
    const m = message as any;
    if (m.type === 'steer' && typeof m.prompt === 'string') {
      if (!threadId || !turnId || (m.expectedTurnId && m.expectedTurnId !== turnId)) {
        process.send?.({ type: 'steer-error', taskId, steerId: m.steerId }, () => {});
        return;
      }
      void rpc
        .request('turn/steer', {
          threadId,
          expectedTurnId: m.expectedTurnId ?? turnId,
          input: [textInput(m.prompt)],
        })
        .then(
          () => process.send?.({ type: 'steered', taskId, steerId: m.steerId }, () => {}),
          () => process.send?.({ type: 'steer-error', taskId, steerId: m.steerId }, () => {}),
        );
    }
    if (m.type === 'answer') {
      const parsed = questionAnswer.safeParse(m.submission);
      if (parsed.success)
        void questions.answer(parsed.data).then((accepted) => {
          if (!accepted && process.connected)
            process.send?.({ type: 'answer-error', token: parsed.data.token, taskId }, () => {});
        });
    }
    if (m.type === 'stop' && !stopRequested) {
      if (m.expectedTurnId) {
        if (!threadId || !turnId || m.expectedTurnId !== turnId) return;
        stoppingTurn = turnId;
      } else {
        questions.clear();
        stopped = true;
      }
      stopRequested = true;
      emit({
        kind: 'notice',
        attention: true,
        text: stoppingTurn ? 'Worker Stop requested.' : 'Stop requested from the dashboard.',
      });
      if (threadId && turnId && !stopPromise)
        stopPromise = rpc.request('turn/interrupt', { threadId, turnId }).then(
          () => {},
          () => {},
        );
    }
  };
  process.on('message', control);
  process.send?.({ type: 'stoppable' }, () => {});
  let reportingTool: ReturnType<typeof reportTool> | undefined;
  // Only the pre-dispatch phase proves no turn was requested. A lost
  // turn/start response must stay ambiguous, even if no start event arrived.
  let blocker: LaunchBlocker = 'native-startup-failed';
  let submitted = false;
  try {
    if (process.env.CODEX_STATUS_REPORT_TARGET && process.env.CODEX_STATUS_ASSIGNED_GROUP)
      reportingTool = reportTool(spool.path, process.env.CODEX_STATUS_REPORT_TARGET);
    if (meteredUntil !== undefined && modelSettings.requestedServiceTier !== 'fast')
      throw new TierRequestError('fast-consent-invalid');
    const selecting =
      standaloneDot && !!(settings.model || settings.effort || modelSettings.requestedServiceTier);
    await rpc.connect(reportingTool?.config, reportingTool || selecting ? cwd : undefined);
    const tier = modelSettings.requestedServiceTier;
    const verifySelection = async () => {
      blocker =
        meteredUntil !== undefined
          ? 'fast-policy-unavailable'
          : ordinary
            ? 'standard-policy-unavailable'
            : tier === 'fast'
              ? 'fast-unverified'
              : 'selection-unverified';
      // The cached service response never authorizes a native turn.
      const catalog = selectionPolicy(
        await readSelection(
          rpc,
          cwd,
          (ordinary || tier === 'fast') && threadId ? threadId : undefined,
        ),
        await turnTier(),
      );
      if (
        meteredUntil !== undefined &&
        (!catalog[fastIdentity] || catalog[fastIdentity] !== process.env.CODEX_STATUS_FAST_IDENTITY)
      )
        throw new TierRequestError('fast-identity-unverified');
      selectSettings(catalog, {
        mode: sessionId ? 'resume' : 'new',
        model: settings.model,
        reasoningEffort: settings.effort,
        serviceTier: tier ?? undefined,
        meteredUntil,
      });
      return catalog;
    };
    const fresh = selecting
      ? await verifySelection().catch((error) => {
          if (error instanceof TierRequestError) throw error;
          if (ordinary) throw new TierRequestError('standard-policy-unavailable');
          if (meteredUntil !== undefined) throw new TierRequestError('fast-policy-unavailable');
          throw new Error('Could not verify included-only settings. Turn withheld.');
        })
      : null;
    blocker = 'native-startup-failed';
    if (!sessionId) await gate('allocate');
    const setupOverrides =
      creating || compact || (selecting && !sessionId)
        ? {
            ...(!standaloneDot && tier ? { serviceTier: tier } : {}),
            ...(settings.effort ? { config: { model_reasoning_effort: settings.effort } } : {}),
          }
        : {};
    const thread = sessionId
      ? await rpc.request('thread/resume', {
          threadId: sessionId,
          // Execution needs live state, not the potentially huge stored history.
          excludeTurns: true,
          cwd,
          ...(!standaloneDot && settings.model ? { model: settings.model } : {}),
          ...(!standaloneDot && modelSettings.requestedServiceTier
            ? { serviceTier: modelSettings.requestedServiceTier === 'fast' ? 'fast' : null }
            : {}),
          approvalPolicy: 'never',
          sandbox: settings.sandbox,
          persistExtendedHistory: true,
          ...setupOverrides,
        })
      : await rpc.request('thread/start', {
          cwd,
          ...(settings.model ? { model: settings.model } : {}),
          ...(!standaloneDot && modelSettings.requestedServiceTier
            ? { serviceTier: modelSettings.requestedServiceTier === 'fast' ? 'fast' : null }
            : {}),
          approvalPolicy: 'never',
          sandbox: settings.sandbox,
          experimentalRawEvents: false,
          persistExtendedHistory: true,
          ...setupOverrides,
          ...(data.title && data.title !== 'Codex task' ? { serviceName: data.title } : {}),
        });
    blocker = 'session-unverified';
    threadId = thread.thread?.id;
    if (typeof threadId !== 'string' || !threadId)
      throw new Error('Codex App Server did not return a session ID');
    if (sessionId && threadId !== sessionId)
      throw new Error('Codex resumed a different native thread. Turn was withheld.');
    if (standaloneDot && thread.thread?.status?.type === 'active') {
      blocker = 'thread-active';
      throw new Error('Active native thread. Turn withheld.');
    }
    blocker = 'model-unverified';
    if (fresh && thread.modelProvider !== 'openai')
      throw new Error('Included model provider unverified. Turn withheld.');
    const selectedModel = settings.model ?? thread.model;
    const speed = fresh ? turnSpeed(fresh, selectedModel, tier, meteredUntil) : undefined;
    if (standaloneDot && !speed && thread.serviceTier != null && thread.serviceTier !== 'default') {
      blocker = 'nonstandard-inherited-speed';
      throw new Error('Nonstandard inherited speed. Turn withheld.');
    }
    blocker = 'permissions-unverified';
    if (standaloneDot || process.env.CODEX_STATUS_DOT_PERMISSION === '1') {
      const wanted = settings.bypass
        ? 'dangerFullAccess'
        : settings.sandbox === 'read-only'
          ? 'readOnly'
          : 'workspaceWrite';
      if (
        (!standaloneDot && !sessionId) ||
        (standaloneDot && !settings.bypass && thread.sandbox?.networkAccess === true) ||
        thread.thread?.cwd !== cwd ||
        thread.sandbox?.type !== wanted ||
        thread.approvalPolicy !== 'never'
      )
        throw new Error(
          'Coordination needs setup. Codex did not confirm the reviewed Dot session permissions. Turn withheld.',
        );
    }
    blocker = 'native-startup-failed';
    if (typeof thread.model === 'string' || typeof thread.reasoningEffort === 'string') {
      modelSettings.observed = {
        model: typeof thread.model === 'string' ? thread.model : null,
        reasoningEffort: typeof thread.reasoningEffort === 'string' ? thread.reasoningEffort : null,
        ...('serviceTier' in thread
          ? { serviceTier: typeof thread.serviceTier === 'string' ? thread.serviceTier : null }
          : {}),
        source: 'app-server',
        at: null,
        workingDirectory: cwd,
      };
      emit({ kind: 'settings', settings: modelSettings });
    }
    if (process.send && process.connected)
      process.send(
        {
          type: 'session',
          taskId,
          id: threadId,
          resolved: {
            model: thread.model,
            reasoningEffort: thread.reasoningEffort,
            serviceTier: thread.serviceTier,
          },
          model: settings.model ?? thread.model,
          reasoningEffort: settings.effort ?? thread.reasoningEffort,
        },
        () => {},
      );
    spool.rememberDirectory(threadId, cwd);
    emit({ kind: 'thread', threadId });
    await gate('enroll');
    if (
      creating &&
      (thread.model !== settings.model ||
        thread.approvalPolicy !== 'never' ||
        thread.sandbox?.type !==
          (settings.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite') ||
        thread.thread?.cwd !== cwd ||
        (settings.effort && thread.reasoningEffort !== settings.effort) ||
        (tier &&
          (tier === 'fast'
            ? !['fast', 'priority'].includes(thread.serviceTier)
            : thread.serviceTier !== 'default')))
    ) {
      throw new Error(
        'Coordination needs setup. Native execution settings differ from the approved creation profile.',
      );
    }
    usage = new ExecutionUsage(
      !sessionId,
      sessionId ? new SessionMetricsReader().read(thread.thread) : null,
    );
    const imageInputs = flags.flatMap((f, i) =>
      f === '--image' && flags[i + 1] ? [{ type: 'localImage', path: flags[i + 1] }] : [],
    );
    if (compact) {
      if (thread.thread.status?.type === 'active')
        throw new Error('The native thread is active. Compaction withheld.');
      if (!sessionId || !enrolledHelper(spool.path, sessionId))
        throw new Error('Compaction needs current enrollment.');
      await gate('compact');
      const completed = new Promise<any>((resolve) => {
        resolveTurn = resolve;
      });
      const timeout = setTimeout(() => resolveTurn?.(null), 120000);
      try {
        compactSent = true;
        await rpc.request('thread/compact/start', { threadId });
        const result = await completed;
        if (result?.status === 'failed')
          throw new Error(
            'Native compaction failed: ' +
              String(result.error?.message ?? 'check the task timeline'),
          );
        if (!compactEvidence || result?.id !== compactEvidence || result.status !== 'completed')
          throw new Error(
            'Native compaction completion unconfirmed. Inspect the session before another request.',
          );
        emit({ kind: 'notice', text: 'Native context compaction completed.' });
        emit({ kind: 'run-ended', exitCode: 0, interrupted: false });
      } finally {
        clearTimeout(timeout);
      }
      return;
    }
    let userInput = options.prompt;
    const helper = sessionId || creating ? enrolledHelper(spool.path, threadId) : null;
    const assigned = process.env.CODEX_STATUS_ASSIGNED_GROUP;
    if (assigned && (!helper || basename(dirname(helper)) !== assigned))
      throw new Error('Coordination needs setup. Participant enrollment changed before dispatch.');
    if (helper && reportingTool) {
      await reportingTool.bind(rpc, helper);
      userInput += reportingTool.lead
        ? reporting === 'review'
          ? '\nUse only codex_status_lead tools, no shell or files. Handle every return. Verify before accept. Decide from authorized context, never infer consent. Use only approved profiles for new owners.'
          : '\nUse only codex_status_lead tools, no shell or files. Inspect missing IDs. Use requires for dependencies and accept only after verification. Create only with an approved automatic base. Never infer consent.'
        : '\nYour scoped helper is the codex_status_worker report tool, already bound to this task and revision. Use it before ending. No shell or network setup. For a decision outside your instructions, ask the coordinator with a question report if ending your turn, or one live question if waiting. Do not send both for the same decision.';
    } else if (helper) {
      const issue = await checkHelper(rpc, helper, cwd, thread);
      if (issue && assigned) throw new Error(issue);
      if (issue) emit({ kind: 'notice', attention: true, text: issue });
      userInput +=
        '\n\n' +
        (issue ??
          'Local coordination helper: ' +
            shellWord(helper) +
            '. Contract v2. Use help on first use, contract change or error.');
    }
    const prompt =
      monitoredPrompt(userInput, requestProgress, planRunId, undefined, standaloneDot) +
      (reporting === 'review'
        ? '\nGive the decision and next action.'
        : reporting === 'routine'
          ? '\nGive a brief result, checks and evidence references.'
          : '');
    await gate('work');
    let result: any;
    for (let retry = 0; ; retry++) {
      finalReply = undefined;
      const completed = new Promise<any>((resolve) => {
        resolveTurn = resolve;
      });
      // A resume or helper check may take time. Revalidate speed just
      // before dispatch as well as before allocating a native session.
      if (
        selecting &&
        (retry || ordinary || speed === 'priority') &&
        turnSpeed(await verifySelection(), selectedModel, tier, meteredUntil) !== speed
      )
        throw new Error('Turn speed changed. Dispatch withheld.');
      if (retry && process.connected) process.send?.({ type: 'retry-turn', taskId }, () => {});
      submittedSpeed = speed;
      submitted = true;
      const turn = await rpc.request('turn/start', {
        threadId,
        input: [textInput(prompt), ...imageInputs],
        cwd,
        approvalPolicy: 'never',
        ...(settings.model ? { model: settings.model } : {}),
        ...(settings.effort ? { effort: settings.effort } : {}),
        ...(speed
          ? { serviceTierForTurn: speed }
          : !standaloneDot && modelSettings.requestedServiceTier
            ? {
                serviceTier: creating
                  ? tier
                  : modelSettings.requestedServiceTier === 'fast'
                    ? 'fast'
                    : null,
              }
            : {}),
      });
      if (ordinary || speed === 'priority') {
        if (turn?.turn?.status === 'failed') {
          result = turn.turn;
          break;
        }
        if (
          typeof turn?.turn?.id !== 'string' ||
          !turn.turn.id ||
          (startedId && startedId !== turn.turn.id)
        )
          throw new Error('Turn start unconfirmed. Check the original key.');
        if (speed === 'priority' && turn.turn.status === 'inProgress') {
          acknowledgedId = turn.turn.id;
          confirmFast();
        }
      }
      turnId = turn.turn?.id ?? turnId;
      if (turnId && process.send && process.connected)
        process.send({ type: 'turn', taskId, turnId }, () => {});
      result = await completed;
      if (disconnected) throw new Error(disconnected);
      resolveTurn = undefined;
      if (
        result?.status !== 'failed' ||
        stopRequested ||
        assigned ||
        (standaloneDot && askedForInput) ||
        ordinary ||
        speed === 'priority' ||
        retry >= maxTurnRetries
      )
        break;
      const message = result.error?.message;
      if (
        typeof message === 'string' &&
        /\b404\b/.test(message) &&
        /\bcompact(?:ion)?\b/i.test(message)
      ) {
        emit({
          kind: 'notice',
          text: 'Codex’s compaction endpoint returned HTTP 404. Upgrade Codex CLI before resuming this session; repeating the same turn cannot repair the missing endpoint.',
        });
        break;
      }
      emit({
        kind: 'notice',
        text: `Codex reported a failed turn. Retrying (${retry + 1}/${maxTurnRetries})…`,
      });
      await delay(Math.min(5000, 500 * 2 ** retry));
      if (stopRequested) break;
    }
    await stopPromise;
    const failed = result?.status === 'failed';
    if (failed && (ordinary || submittedSpeed === 'priority')) {
      const info = result.error?.codexErrorInfo;
      if (
        [
          'usageLimitExceeded',
          'sessionBudgetExceeded',
          'apiKeySpendLimitExceeded',
          'projectSpendLimitExceeded',
          'organizationSpendLimitExceeded',
          'rateLimitExceeded',
        ].includes(info)
      )
        refuseTier('limit-reached');
      else if (
        [
          'unauthorized',
          'modelNotFound',
          'inferenceHookDenied',
          'policyCapacityUnavailable',
          'badRequest',
        ].includes(info) ||
        [401, 403].includes(info?.httpConnectionFailed?.httpStatusCode)
      )
        refuseTier('access-denied');
      result = {
        ...result,
        error: { message: 'Turn failed. Check the original turn. No tier fallback.' },
      };
    }
    if (failed && assigned)
      process.stderr.write(
        redact(String(result.error?.message || 'Codex reported a failed turn.')).slice(0, 4000) +
          '\n',
      );
    emit({
      kind: 'turn-ended',
      failed,
      ...(failed
        ? {
            message:
              typeof result.error?.message === 'string' && result.error.message.trim()
                ? redact(result.error.message).slice(0, 8000)
                : 'Codex turn failed after automatic retries',
          }
        : {}),
    });
    if (requestProgress && !sawPlan)
      emit({
        kind: 'notice',
        text: 'A structured plan was requested, but Codex did not emit one. Milestones are unavailable for this run.',
      });
    emit({
      kind: 'run-ended',
      exitCode: failed ? 1 : 0,
      interrupted,
      stopped,
    });
    if (process.send && process.connected && stopped) process.send({ type: 'stopped' }, () => {});
    process.exitCode = failed ? 1 : 0;
  } catch (error) {
    if (error instanceof TierRequestError) blocker = error.code;
    if (
      (submittedSpeed === 'priority' || (ordinary && submittedSpeed)) &&
      error instanceof AppServerRejection &&
      !started
    ) {
      refuseTier('request-rejected');
      error = new Error('App Server rejected turn/start. No fallback.');
    }
    if (standaloneDot && !submitted && !started && process.connected)
      process.send?.({ type: 'selection-withheld', taskId, reason: blocker }, () => {});
    interrupted = true;
    const errorText = error instanceof Error ? error.message : 'Codex App Server run failed';
    emit({ kind: 'error', text: errorText });
    process.stderr.write(`${redact(errorText)}\n`);
    emit({ kind: 'run-ended', exitCode: 1, interrupted, stopped });
    process.exitCode = 1;
  } finally {
    clearInterval(lease);
    clearInterval(workerTimer);
    process.off('message', control);
    process.off('disconnect', parentDisconnected);
    rpc.close();
    reportingTool?.close();
  }
  console.log(`App Server run ended for ${basename(cwd)}.`);
}
