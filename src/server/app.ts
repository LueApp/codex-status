import { DotError } from './dot/binding.js';
import { directLocalRequest } from './direct-local.js';
import { RunSummaries, type SummaryConfig } from './run-summary.js';
import { isCoordinationWait } from '../shared/events.js';
import { usageRoutes, type UsageConfig } from './usage-routes.js';
import { Coordination, CoordinationError } from './coordination.js';
import { coordinationRoutes } from './coordination-routes.js';
import Fastify, { type FastifyRequest } from 'fastify';
import staticPlugin from '@fastify/static';
import { existsSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { RemoteManager, RemoteError } from './remote.js';
import type { ServiceUpdater } from './service-update.js';
import { releaseVersion } from '../shared/service-version.js';
import { Previews } from './previews.js';
import { previewRoutes } from './preview-routes.js';
import { reviewRequest, reviewTask } from './task-review.js';
import { NativeClipboard, ClipboardError, type ClipboardReader } from './clipboard.js';
import { Spool, ReviewConflict } from '../collector/spool.js';
import { z } from 'zod';
import type { ServerResponse, OutgoingHttpHeaders } from 'node:http';
import { questionAnswer } from '../shared/questions.js';
import { eventSchema, hasActiveExecution } from '../shared/events.js';
import { createAuth, type AuthConfig } from './auth.js';
import { IngestConflict, MissingCreation, Store } from './store.js';
import { ExchangeActions, ExchangeConflict } from './exchange-actions.js';
import { exchangeRequest } from '../shared/exchange-actions.js';
import { SessionStore } from './sessions.js';
import { consumePairing, approvedPairingOrigin } from './pairing.js';
import { serviceOrigin } from '../shared/connection.js';
import { sessionLifetimeSeconds, sessionRenewalHeader } from '../shared/session.js';
import { EXECUTION_BODY_LIMIT } from '../shared/attachments.js';
import { Uploads, UploadError } from './uploads.js';
import { uploadCreateSchema, uploadChunkSchema, UPLOAD_BODY_LIMIT } from '../shared/uploads.js';
import { readResponseImage, responseImageRequest } from './response-images.js';
import { executionSchema } from '../shared/execution.js';
import {
  Executions,
  ExecutionCapacityError,
  ExecutionSessionConflictError,
  type ExecutionConfig,
} from './execution.js';
import { listDirectories, DirectoryError } from '../collector/working-directory.js';
import { resumeMetadata } from '../collector/exec-runner.js';
import {
  sessionSchema,
  sessionIdSchema,
  historyCursorSchema,
  historyPageSchema,
} from '../shared/sessions.js';
const serviceVersion = (createRequire(import.meta.url)('../../package.json') as { version: string })
  .version;

export interface AppConfig extends AuthConfig {
  dbPath: string;
  webRoot?: string;
  heartbeatTimeoutMs?: number;
  secureCookie?: boolean;
  allowedOrigins?: string[];
  allowedHosts?: string[];
  pairingPath?: string;
  execution?: ExecutionConfig;
  // Consult the private CLI policy. Absence of that policy always disables handoff.
  artifactHandoff?: 'owner';
  clipboard?: ClipboardReader;
  usage?: UsageConfig;
  serviceUpdater?: ServiceUpdater;
  runSummary?: SummaryConfig;
}
export async function buildApp(config: AppConfig) {
  const sessionCookie = (token: string) =>
    `dashboard_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${sessionLifetimeSeconds}${config.secureCookie ? '; Secure' : ''}`;
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024, requestTimeout: 15000 });
  const store = new Store(config.dbPath);
  const summaries = config.runSummary ? new RunSummaries(store, config.runSummary) : null;
  const sessions = new SessionStore(store);
  const historyCleanup = setInterval(() => {
    sessions.pruneHistory();
    uploads?.prune();
    coordination?.artifacts?.prune();
  }, 60000);
  const remoteSecret = randomBytes(32).toString('base64url');
  const auth = createAuth(config, remoteSecret);
  const clipboard = config.clipboard ?? new NativeClipboard();
  const remote = new RemoteManager(
    store,
    () => {
      const address = app.server.address();
      if (!address || typeof address === 'string') throw new Error('TCP listener required');
      return `http://127.0.0.1:${address.port}`;
    },
    remoteSecret,
    config.execution?.machine ?? 'Codex machine',
  );
  app.addHook('onListen', async () => {
    remote.start();
  });
  const origins = new Set((config.allowedOrigins ?? []).map(serviceOrigin));
  const hosts = new Set(['localhost', '127.0.0.1', '[::1]', ...(config.allowedHosts ?? [])]);
  const uploads = config.execution?.enabled ? new Uploads(store, config.execution.spoolPath) : null;
  const executions = config.execution
    ? new Executions(store, config.execution, () => {
        store.changed();
        broadcast();
      })
    : null;
  const coordination = executions?.config.enabled
    ? new Coordination(
        store,
        executions,
        config.mode === 'local' && config.artifactHandoff === 'owner',
      )
    : null;
  if (coordination) coordinationRoutes(app, coordination, auth.operator);
  const timeout = config.heartbeatTimeoutMs ?? 35000;
  const clients = new Map<ServerResponse, { dispose: () => void; operator: boolean }>();
  let closing = false;
  let notifyTimer: ReturnType<typeof setTimeout> | undefined;
  const taskControls = (task: Parameters<typeof sessions.displayTask>[0]) => {
    if (task.demo || task.collectorId !== config.execution?.collectorId) return task;
    const controls = executions?.taskControls(task.id);
    const questionControl = hasActiveExecution(task) ? controls?.questionControl : undefined;
    return {
      ...task,
      ...controls,
      questionControl,
      ...(questionControl && {
        input: questionControl.questions[0].question,
        ...(questionControl.blocking && {
          status: 'needs_input' as const,
          stage: 'Waiting for your answer',
        }),
      }),
    };
  };
  const displayTasks = (tasks: Parameters<typeof sessions.displayTasks>[0]) => {
    const displayed = sessions.displayTasks(tasks).map(taskControls);
    return coordination?.displayTasks(displayed) ?? displayed;
  };
  const displayTask = (task: Parameters<typeof sessions.displayTask>[0]) => displayTasks([task])[0];
  const snapshot = () => {
    const value = store.snapshot(timeout);
    const tasks =
      value.tasksTruncated && coordination
        ? coordination.includeOverviewPeers(value.tasks)
        : value.tasks;
    return { ...value, tasks: displayTasks(tasks) };
  };
  let lastRevision = store.revision();
  const revisionTimer = setInterval(() => {
    const current = store.revision();
    if (current !== lastRevision) {
      lastRevision = current;
      broadcast();
    }
  }, 1000);
  function broadcast() {
    if (!clients.size || notifyTimer) return;
    notifyTimer = setTimeout(() => {
      notifyTimer = undefined;
      const s = snapshot();
      const format = (value: typeof s) =>
        `id: ${s.revision}\nevent: snapshot\ndata: ${JSON.stringify(value)}\n\n`;
      const dot = coordination?.dotOverview();
      let message: string | undefined, operatorMessage: string | undefined;
      for (const [client, { operator }] of clients) {
        if (client.writableLength > 2 * 1024 * 1024) client.destroy();
        else if (operator && dot) client.write((operatorMessage ??= format({ ...s, dot })));
        else client.write((message ??= format(s)));
      }
    }, 100);
  }
  app.addHook('onRequest', async (req, reply) => {
    let host: string;
    try {
      host = new URL(`http://${req.headers.host}`).hostname;
    } catch {
      return reply.code(400).send({ error: 'Invalid host' });
    }
    if (!hosts.has(host))
      return reply.code(403).send({ error: 'Host is not authorized for this service' });
    const origin = req.headers.origin;
    if (origin && !origins.has(origin) && approvedPairingOrigin(config.pairingPath, origin))
      origins.add(origin);
    const self = `${req.protocol}://${req.headers.host}`;
    if (origin && origin !== self && !origins.has(origin))
      return reply.code(403).send({
        error:
          'Website origin is not authorized. Connect with web2local on the service machine first.',
      });
    if (origin) {
      reply
        .header('Access-Control-Allow-Origin', origin)
        .header('Vary', 'Origin')
        .header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        .header(
          'Access-Control-Allow-Headers',
          'Content-Type, Authorization, X-Codex-Status, X-Codex-Expected-Machine',
        )
        .header('Access-Control-Expose-Headers', sessionRenewalHeader)
        .header('Access-Control-Allow-Private-Network', 'true');
    }
    if (req.method === 'OPTIONS') return reply.code(204).send();
    if (origin && origin !== self && req.method === 'POST' && req.headers['x-codex-status'] !== '1')
      return reply.code(403).send({ error: 'Explicit application request required' });
    reply
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer')
      .header(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' http://127.0.0.1:* http://localhost:* https:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      )
      .header('X-Frame-Options', 'DENY');
    const path = req.url.split('?')[0];
    if (path === '/healthz' || path === '/api/health') return;
    if (path.startsWith('/api/ingest/')) {
      const id = await auth.collector(req);
      if (!id) return reply.code(401).send({ error: 'Collector authentication required' });
      (req as typeof req & { collectorId: string }).collectorId = id;
      return;
    }
    if (
      (path === '/api/coordination/agent' || path === '/api/coordination/dot') &&
      req.method === 'POST'
    )
      return; // Capability authenticated in its sole handler.
    if (path === '/api/login' || path === '/api/pair') return;
    if (path.startsWith('/api/') && path !== '/api/logout') {
      const renewed = await auth.renew(req);
      if (renewed)
        reply.header(sessionRenewalHeader, renewed).header('Set-Cookie', sessionCookie(renewed));
    }
    if (path.startsWith('/api/') && req.headers['x-codex-expected-machine']) {
      if (!(await auth.viewer(req)))
        return reply.code(401).send({ error: 'Viewer authentication required' });
      if (req.headers['x-codex-expected-machine'] !== remote.identity()?.id)
        return reply.code(409).send({
          error:
            'This local address now belongs to a different PC. Refresh the workspace before continuing.',
        });
    }
    if (path === '/api/auth') return;
    if (path.startsWith('/api/') && !(await auth.viewer(req)))
      return reply.code(401).send({ error: 'Viewer authentication required' });
  });
  app.setErrorHandler((error, _req, reply) => {
    reply
      .code(
        error instanceof CoordinationError || error instanceof DotError
          ? error.status
          : error instanceof z.ZodError ||
              error instanceof UploadError ||
              error instanceof DirectoryError ||
              error instanceof RemoteError
            ? 400
            : 500,
      )
      .send({
        error:
          error instanceof CoordinationError ||
          error instanceof DotError ||
          error instanceof UploadError ||
          error instanceof DirectoryError ||
          error instanceof RemoteError
            ? error.message
            : error instanceof z.ZodError
              ? 'Invalid request'
              : 'Request failed',
      });
  });
  app.get('/healthz', async () => {
    store.revision();
    return { ok: true };
  });
  app.get('/api/health', async () => ({ service: 'codex-status', version: serviceVersion }));
  const previews = new Previews(
    () => (app.server.address() as { port?: number } | null)?.port ?? 4310,
  );
  previewRoutes(app, auth, previews);
  if (config.usage) usageRoutes(app, config.usage, auth);
  const canManageDelivery = async (req: FastifyRequest) =>
    !!config.execution &&
    config.mode === 'local' &&
    directLocalRequest(req) &&
    (await auth.operator(req));
  app.get('/api/auth', async (req) => ({
    canManageDelivery: await canManageDelivery(req),
    version: serviceVersion,
    authenticated: await auth.viewer(req),
    mode: config.mode,
    canViewUsage: !!config.usage && (await auth.operator(req)),
    canManageUsage: !!config.usage && !auth.isRemote(req) && (await auth.operator(req)),
    canExecute: !!config.execution?.enabled && (await auth.operator(req)),
    canConfigureModels: !!config.execution?.enabled && (await auth.operator(req)),
    canBrowseDirectories: !!config.execution?.enabled && (await auth.operator(req)),
    canUploadFiles: !!config.execution?.enabled && (await auth.operator(req)),
    canAttachFiles: !!config.execution?.enabled && (await auth.operator(req)),
    canPasteFilePaths:
      config.mode === 'local' &&
      !!config.execution?.enabled &&
      clipboard.available &&
      directLocalRequest(req) &&
      (await auth.operator(req)),
    canSkipGitRepoCheck: !!config.execution?.enabled && (await auth.operator(req)),
    canCoordinate: !!coordination && (await auth.operator(req)),
    canRememberRunSettings: !!config.execution?.enabled && (await auth.operator(req)),
    canRenameSessions: await auth.operator(req),
    canEditHistory: !!config.execution?.enabled && (await auth.operator(req)),
    canSummarizeRuns: !!summaries && (await auth.operator(req)),
    canReviewTasks: !!config.execution && (await auth.operator(req)),
    canManageRemote: !auth.isRemote(req) && (await auth.operator(req)),
    canUpdateService: !!config.serviceUpdater && auth.isRemote(req) && !!remote.identity(),
    canPairAccounts: !auth.isRemote(req) && (await auth.operator(req)),
    canPreview: await auth.operator(req),
    remote: auth.isRemote(req),
    collectorId: (await auth.viewer(req)) ? config.execution?.collectorId : undefined,
    machine: (await auth.viewer(req)) ? config.execution?.machine : undefined,
    accountMachine: (await auth.viewer(req)) ? remote.identity() : undefined,
  }));
  app.route({
    method: ['GET', 'POST'],
    url: '/api/service-update',
    async handler(req, reply) {
      const identity = remote.identity();
      if (!auth.isRemote(req) || !config.serviceUpdater || !identity)
        return reply
          .code(403)
          .send({ error: 'A paired connection to an installed machine service is required.' });
      if (req.method === 'GET') return { update: config.serviceUpdater.status(identity) };
      const { deviceId, version } = z
        .strictObject({
          deviceId: z.string().regex(/^[a-f0-9]{32}$/),
          version: z.string().regex(releaseVersion),
        })
        .parse(req.body);
      if (deviceId !== identity.id)
        return reply.code(409).send({ error: 'This request targets a different paired PC.' });
      return reply.code(202).send({ update: await config.serviceUpdater.start(identity, version) });
    },
  });
  app.get('/api/remote-control', async (req, reply) => {
    if (!(await auth.operator(req)))
      return reply.code(403).send({ error: 'Local operator access required' });
    return remote.refresh();
  });
  app.post('/api/remote-control/enable', async (req, reply) => {
    if (!(await auth.operator(req)))
      return reply.code(403).send({ error: 'Local operator access required' });
    return reply
      .code(410)
      .send({ error: 'Use account pairing. Shared enrollment keys are retired.' });
  });
  app.post('/api/remote-control/pair/start', async (req, reply) => {
    if (!(await auth.operator(req)))
      return reply.code(403).send({ error: 'Local operator access required' });
    const { relayUrl } = z.object({ relayUrl: z.string().max(2000) }).parse(req.body);
    return remote.startPair(relayUrl);
  });
  app.post('/api/remote-control/pair/confirm', async (req, reply) => {
    if (!(await auth.operator(req)))
      return reply.code(403).send({ error: 'Local operator access required' });
    const { pairId, ownerId } = z
      .object({
        pairId: z.string().regex(/^[a-f0-9]{32}$/),
        ownerId: z.string().regex(/^github:[0-9]+$/),
      })
      .parse(req.body);
    return remote.confirm(pairId, ownerId);
  });
  app.post('/api/remote-control/disable', async (req, reply) => {
    if (!(await auth.operator(req)))
      return reply.code(403).send({ error: 'Local operator access required' });
    return remote.disable();
  });
  let attempts = 0,
    resetAt = 0;
  app.post('/api/login', async (req, reply) => {
    const origin = req.headers.origin;
    if (Date.now() > resetAt) {
      attempts = 0;
      resetAt = Date.now() + 60000;
    }
    if (++attempts > 10) return reply.code(429).send({ error: 'Try again in one minute' });
    const { password } = z.object({ password: z.string().max(1024) }).parse(req.body);
    const token = await auth.login(
      password,
      origin && origin !== `${req.protocol}://${req.headers.host}` ? origin : undefined,
    );
    if (!token) return reply.code(401).send({ error: 'Sign-in failed' });
    reply.header('Set-Cookie', sessionCookie(token));
    return { ok: true, session: token };
  });
  app.post('/api/pair', async (req, reply) => {
    const { secret } = z.object({ secret: z.string().max(128) }).parse(req.body);
    if (config.mode !== 'local' || !consumePairing(config.pairingPath, req.headers.origin, secret))
      return reply.code(401).send({
        error:
          'Pairing unavailable or expired. Start/connect with web2local again, or use the service password.',
      });
    const token = await auth.issue(req.headers.origin);
    return { ok: true, session: token };
  });
  app.get('/api/executions', async (req, reply) => {
    const { sessionId, retryTaskId } = z
      .object({
        sessionId: z.string().uuid().optional(),
        retryTaskId: z.string().uuid().optional(),
      })
      .parse(req.query);
    if (retryTaskId) {
      if (!executions?.config.enabled || !(await auth.operator(req)))
        return reply.code(403).send({ error: 'Operator access is required to retry a task.' });
      const task = store.task(retryTaskId);
      if (!task || task.demo || task.collectorId !== executions.config.collectorId)
        return reply.code(404).send({ error: 'Task unavailable on this machine.' });
      if (!task.endedAt || !['failed', 'interrupted'].includes(task.status))
        return reply.code(409).send({ error: 'This task is no longer awaiting a retry.' });
      return executions.retryDetails(task);
    }
    if (sessionId) {
      if (!executions || !config.execution?.enabled || !(await auth.operator(req)))
        return reply.code(403).send({ error: 'Operator access is required for reply settings.' });
      const profile = coordination?.coordinatorReplyProfile(sessionId);
      if (profile) {
        const { cwd, bypass, sandbox, skipGitRepoCheck, serviceTier } = profile;
        return {
          replyWorkspace: cwd,
          replySettings: { bypass, sandbox, skipGitRepoCheck, serviceTier },
        };
      }
      return { replySettings: executions.replySettings(sessionId) };
    }
    return { executions: executions?.list() ?? [] };
  });
  app.post('/api/directories', async (req, reply) => {
    if (!config.execution?.enabled || !(await auth.operator(req)))
      return reply
        .code(403)
        .send({ error: 'Operator access on an execution-enabled machine is required' });
    const { path } = z.object({ path: z.string().max(4000).optional() }).parse(req.body);
    return listDirectories(path);
  });
  app.post('/api/clipboard-paths', async (req, reply) => {
    if (
      config.mode !== 'local' ||
      !config.execution?.enabled ||
      !directLocalRequest(req) ||
      req.headers['x-codex-status'] !== '1' ||
      !(await auth.operator(req))
    )
      return reply.code(403).send({
        error: 'Clipboard path paste requires a direct local connection and operator access.',
      });
    if (req.body !== undefined && req.body !== null) z.object({}).strict().parse(req.body);
    try {
      return await clipboard.read();
    } catch (error) {
      if (error instanceof ClipboardError)
        return reply.code(error.status).send({ error: error.message });
      return reply.code(503).send({ error: 'Desktop clipboard access is unavailable.' });
    }
  });
  app.post('/api/session-location', async (req, reply) => {
    if (!config.execution?.enabled || !(await auth.operator(req)))
      return reply
        .code(403)
        .send({ error: 'Operator access on an execution-enabled machine is required' });
    const { sessionId } = z.object({ sessionId: z.string().uuid() }).parse(req.body);
    try {
      return { path: (await resumeMetadata(sessionId, config.execution?.spoolPath)).cwd };
    } catch {
      throw new DirectoryError(
        'The saved folder could not be read. Enter a working directory explicitly.',
      );
    }
  });
  app.post('/api/execution-options', async (req, reply) => {
    if (!executions || !config.execution?.enabled || !(await auth.operator(req)))
      return reply
        .code(403)
        .send({ error: 'Operator access on an execution-enabled machine is required' });
    const body = z
      .object({ cwd: z.string().max(4000).optional(), sessionId: z.string().uuid().optional() })
      .parse(req.body);
    return executions.options(body);
  });
  app.post('/api/uploads', { bodyLimit: UPLOAD_BODY_LIMIT }, async (req, reply) => {
    if (!uploads || !(await auth.operator(req)))
      return reply.code(403).send({ error: 'Operator access is required to upload files' });
    return uploads.create(uploadCreateSchema.parse(req.body));
  });
  for (const operation of ['chunk', 'finish', 'cancel'] as const) {
    app.post(
      `/api/uploads/:id/${operation}`,
      { bodyLimit: UPLOAD_BODY_LIMIT },
      async (req, reply) => {
        if (!uploads || !(await auth.operator(req)))
          return reply.code(403).send({ error: 'Operator access is required to upload files' });
        const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
        if (operation === 'chunk') return uploads.chunk(id, uploadChunkSchema.parse(req.body));
        if (operation === 'finish') return uploads.finish(id);
        uploads.cancel(id);
        return { ok: true };
      },
    );
  }
  app.post('/api/executions', { bodyLimit: EXECUTION_BODY_LIMIT }, async (req, reply) => {
    if (!executions || !config.execution?.enabled)
      return reply.code(403).send({ error: 'Execution is disabled on this service' });
    if (!(await auth.operator(req)))
      return reply.code(403).send({ error: 'Operator access is required to run Codex' });
    const body = executionSchema.parse(req.body);
    if (body.model && body.reasoningEffort) {
      const choices = await executions.options({ cwd: body.cwd, sessionId: body.sessionId });
      const model = choices.models.find((m) => m.model === body.model);
      if (model && !model.supportedReasoningEfforts.includes(body.reasoningEffort))
        return reply.code(400).send({
          error:
            'This reasoning level is not supported by the selected model. Choose another level.',
        });
    }
    try {
      return await executions.launch(body);
    } catch (error) {
      if (error instanceof DirectoryError || error instanceof UploadError)
        return reply.code(400).send({ error: error.message });
      if (
        error instanceof CoordinationError ||
        error instanceof ExecutionCapacityError ||
        error instanceof ExecutionSessionConflictError
      )
        return reply.code(409).send({ error: error.message });
      return reply.code(409).send({
        error: 'Launch conflict. Check existing runs before retrying.',
      });
    }
  });
  app.post('/api/logout', async (_req, reply) => {
    reply.header('Set-Cookie', 'dashboard_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
    return { ok: true };
  });
  let cachedTasks:
    | {
        revision: number;
        token: string;
        tasks: ReturnType<typeof snapshot>['tasks'];
        truncated: boolean;
      }
    | undefined;
  app.get<{ Querystring: { tasksSince?: string } }>('/api/snapshot', async (req) => {
    const dot = coordination && (await auth.operator(req)) ? coordination.dotOverview() : undefined;
    const revision = store.taskRevision();
    if (!cachedTasks || cachedTasks.revision !== revision) {
      const value = snapshot();
      cachedTasks = {
        revision,
        tasks: value.tasks,
        truncated: value.tasksTruncated,
        token: createHash('sha256').update(JSON.stringify(value.tasks)).digest('base64url'),
      };
    }
    const { token, tasks, truncated } = cachedTasks;
    return {
      ...store.snapshotStatus(timeout),
      dot,
      taskToken: token,
      tasksTruncated: truncated,
      ...(req.query.tasksSince === token ? {} : { tasks }),
    };
  });
  app.get('/api/tasks/:id', async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const task = store.task(id);
    return task ? displayTask(task) : reply.code(404).send({ error: 'Task not found' });
  });
  app.route({
    method: ['GET', 'POST'],
    url: '/api/tasks/:id/summary',
    handler: async (req, reply) => {
      if (!summaries || !(await auth.operator(req)))
        return reply.code(403).send({ error: 'Run summaries require operator access.' });
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const { seq } = z.object({ seq: z.coerce.number().int().positive() }).parse(req.query);
      const task = store.task(id);
      if (!task) return reply.code(404).send({ error: 'Task not found.' });
      if (
        !task.endedAt ||
        task.demo ||
        task.lastSeq !== seq ||
        isCoordinationWait(displayTask(task).status)
      )
        return reply.code(409).send({ error: 'Open the latest finished run to summarize it.' });
      const state = req.method === 'POST' ? summaries.start(task) : summaries.state(task);
      return reply.code(state.status === 'generating' ? 202 : 200).send(state);
    },
  });
  app.post('/api/response-image', async (req, reply) => {
    if (!config.execution?.enabled || !(await auth.operator(req)))
      return reply
        .code(403)
        .send({ error: 'Operator access on the original machine is required.' });
    const input = responseImageRequest.parse(req.body);
    const image = await readResponseImage(store, config.execution.collectorId, input);
    return image ?? reply.code(404).send({ error: 'Image is unavailable on this machine.' });
  });
  app.post('/api/executions/:id/stop', async (req, reply) => {
    if (!executions || !config.execution?.enabled || !(await auth.operator(req)))
      return reply
        .code(403)
        .send({ error: 'Operator access on the execution machine is required.' });
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    try {
      await executions.stop(id);
      return { requested: true };
    } catch {
      return reply.code(409).send({
        error:
          'This run cannot be stopped by this service. It may have ended or the service restarted. Check the task on its machine.',
      });
    }
  });
  app.post('/api/executions/:id/answer', async (req, reply) => {
    if (!executions || !config.execution?.enabled || !(await auth.operator(req)))
      return reply
        .code(403)
        .send({ error: 'Operator access on the execution machine is required.' });
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const submission = questionAnswer.parse(req.body);
    try {
      if (coordination) await coordination.dashboardAnswer(id, submission);
      else await executions.answer(id, submission);
      return { answered: true };
    } catch (error) {
      return reply.code(409).send({ error: (error as Error).message });
    }
  });
  app.post('/api/executions/:id/steer', async (req, reply) => {
    if (!executions || !config.execution?.enabled || !(await auth.operator(req)))
      return reply
        .code(403)
        .send({ error: 'Operator access on the execution machine is required.' });
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { prompt } = z
      .object({
        prompt: z
          .string()
          .min(1)
          .max(64000)
          .refine((v) => v.trim().length > 0),
      })
      .parse(req.body);
    try {
      await executions.steer(id, prompt);
      return { requested: true };
    } catch {
      return reply.code(409).send({
        error:
          'This run cannot accept live input right now. It may have ended or the service restarted; use Follow up after it finishes.',
      });
    }
  });
  // Details and retry stay on the original machine. A rejected creation
  // may have no dashboard task (or a different owner), so bind to the spool.
  app.route({
    method: ['GET', 'POST'],
    url: '/api/delivery-holds',
    handler: async (req, reply) => {
      if (!config.execution || !(await canManageDelivery(req)))
        return reply.code(403).send({ error: 'Local operator access required.' });
      const { spoolPath, collectorId } = config.execution;
      if (!existsSync(spoolPath))
        return reply.code(409).send({ error: 'Local collector unavailable.' });
      const retry =
        req.method === 'POST'
          ? z.strictObject({ taskId: z.uuid(), batchId: z.uuid() }).parse(req.body)
          : null;
      const spool = new Spool(spoolPath);
      try {
        if (retry && !spool.retry(collectorId, retry.taskId, retry.batchId))
          return reply.code(409).send({ error: 'Delivery hold changed. Refresh before retrying.' });
        return { holds: spool.holds(collectorId) };
      } finally {
        spool.close();
      }
    },
  });
  app.post('/api/tasks/:id/review', async (req, reply) => {
    if (!config.execution || !(await auth.operator(req)))
      return reply.code(403).send({ error: 'Operator access on the task’s machine is required.' });
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const task = store.task(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    if (task.collectorId !== config.execution.collectorId || task.demo)
      return reply
        .code(403)
        .send({ error: 'Connect to the original machine to review this task.' });
    try {
      const reviewed = reviewTask(
        store,
        config.execution,
        id,
        reviewRequest.parse(req.body),
        displayTask,
      );
      broadcast();
      return { task: displayTask(reviewed), revision: store.revision() };
    } catch (error) {
      if (error instanceof ReviewConflict) return reply.code(409).send({ error: error.message });
      throw error;
    }
  });
  app.get('/api/sessions', async (req) => {
    const q = z
      .object({
        search: z.string().max(200).default(''),
        folder: z.string().max(4000).default(''),
        collector: z.string().max(200).default(''),
        archived: z.enum(['all', 'yes', 'no']).default('all'),
        cursor: z.string().max(2000).optional(),
      })
      .parse(req.query);
    let cursor = null;
    if (q.cursor) {
      let value: unknown;
      try {
        value = JSON.parse(q.cursor);
      } catch {
        throw new z.ZodError([]);
      }
      cursor = z
        .object({
          created: z.string().datetime(),
          collector: z.string().max(200),
          id: sessionIdSchema,
        })
        .parse(value);
    }
    return {
      ...sessions.list(q.search, q.collector, q.archived, cursor, q.folder),
      canRename: await auth.operator(req),
    };
  });
  const exchangeActions = executions?.config.enabled
    ? new ExchangeActions(store, executions)
    : null;
  app.post('/api/sessions/exchange', async (req, reply) => {
    if (!exchangeActions || !(await auth.operator(req)))
      return reply
        .code(403)
        .send({ error: 'Editing history requires execution and operator access.' });
    const input = exchangeRequest.parse(req.body);
    try {
      const result = await exchangeActions.handle(input);
      if (input.action !== 'preview') broadcast();
      return result;
    } catch (error) {
      if (error instanceof ExchangeConflict) return reply.code(409).send({ error: error.message });
      return reply.code(502).send({
        error:
          'Could not verify Codex history. Refresh the conversation and check this machine’s Codex CLI before trying again.',
      });
    }
  });
  app.post('/api/sessions/rename', async (req, reply) => {
    if (!(await auth.operator(req)))
      return reply.code(403).send({ error: 'Operator access is required to rename sessions.' });
    const { collectorId, sessionId, name } = z
      .object({
        collectorId: z.string().min(1).max(200),
        sessionId: sessionIdSchema,
        name: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .regex(/^[^\r\n]+$/),
      })
      .parse(req.body);
    if (!sessions.rename(collectorId, sessionId, name))
      return reply.code(404).send({ error: 'Session not found. Refresh the session list.' });
    broadcast();
    return { name };
  });
  app.post('/api/sessions/history', async (req, reply) => {
    const body = z
      .object({
        collectorId: z.string().min(1).max(200),
        sessionId: sessionIdSchema,
        cursor: historyCursorSchema.default({ turn: 0, item: 0 }),
        refresh: z.boolean().default(false),
      })
      .parse(req.body);
    try {
      const job = sessions.requestHistory(
        body.collectorId,
        body.sessionId,
        body.cursor,
        body.refresh,
      );
      return (
        job ??
        reply.code(404).send({
          error: 'Session not found for this collector. Refresh the session list and try again.',
        })
      );
    } catch {
      return reply.code(429).send({ error: 'Too many history requests; try again later' });
    }
  });
  app.get('/api/sessions/history/:id', async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return sessions.result(id) ?? reply.code(404).send({ error: 'History request not found' });
  });
  app.post('/api/ingest/sessions', async (req) => {
    const body = z
      .object({
        scanId: z.string().uuid(),
        sessions: z.array(sessionSchema).max(100),
        final: z.boolean(),
      })
      .parse(req.body);
    sessions.ingest(
      (req as typeof req & { collectorId: string }).collectorId,
      body.scanId,
      body.sessions,
      body.final,
    );
    broadcast();
    return { ok: true };
  });
  app.post('/api/ingest/history/poll', async (req) => ({
    jobs: sessions.poll((req as typeof req & { collectorId: string }).collectorId),
  }));
  app.post('/api/ingest/history/result', async (req, reply) => {
    const body = z
      .object({
        id: z.string().uuid(),
        page: historyPageSchema.nullable(),
        error: z.string().max(500).nullable(),
      })
      .parse(req.body);
    if (!body.page && !body.error)
      return reply.code(400).send({ error: 'History result or error required' });
    return sessions.finish(
      (req as typeof req & { collectorId: string }).collectorId,
      body.id,
      body.page,
      body.error,
    )
      ? { ok: true }
      : reply.code(404).send({ error: 'History job not found for collector' });
  });
  app.get('/api/tasks/:id/events', async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { before, limit } = z
      .object({
        before: z.coerce
          .number()
          .int()
          .positive()
          .max(Number.MAX_SAFE_INTEGER)
          .default(Number.MAX_SAFE_INTEGER),
        limit: z.coerce.number().int().min(1).max(100).default(40),
      })
      .parse(req.query);
    return store.timeline(id, before, limit);
  });
  app.post('/api/ingest/events', async (req, reply) => {
    const { events, batchId } = z
      .object({ events: z.array(eventSchema).min(1).max(50), batchId: z.uuid().optional() })
      .parse(req.body);
    if (events.some((e) => Date.parse(e.at) > Date.now() + 300000))
      return reply
        .code(400)
        .send({ error: 'Event timestamp is too far in the future; check collector clock' });
    try {
      const accepted = store.ingest(
        (req as typeof req & { collectorId: string }).collectorId,
        events,
      );
      if (accepted) broadcast();
      return { acknowledged: events.map((e) => e.id), accepted };
    } catch (error) {
      if (error instanceof IngestConflict)
        return reply.code(409).send({
          error: 'Task delivery conflict',
          rejection: batchId ? error.rejection(batchId) : undefined,
        });
      if (error instanceof MissingCreation)
        return reply.code(409).send({ error: 'Missing task creation' });
      throw error;
    }
  });
  app.post('/api/ingest/heartbeat', async (req) => {
    const b = z
      .object({
        machine: z.string().max(500),
        queued: z.number().int().min(0),
        dropped: z.number().int().min(0),
        held: z.int().nonnegative().optional(),
      })
      .parse(req.body);
    store.heartbeat(
      (req as typeof req & { collectorId: string }).collectorId,
      b.machine,
      b.queued,
      b.dropped,
      undefined,
      b.held,
    );
    broadcast();
    return { ok: true };
  });
  app.get('/api/events', async (req, reply) => {
    const operator = !!coordination && (await auth.operator(req));
    if (closing) return reply.code(503).send({ error: 'Service is closing' });
    if (clients.size >= 50) return reply.code(503).send({ error: 'Too many live viewers' });
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      ...(reply.getHeaders() as OutgoingHttpHeaders),
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const s = { ...snapshot(), dot: operator ? coordination?.dotOverview() : undefined };
    // A fresh persisted snapshot on every connection reconciles any Last-Event-ID gap.
    raw.write(`retry: 2000\nid: ${s.revision}\nevent: snapshot\ndata: ${JSON.stringify(s)}\n\n`);
    function dispose() {
      clearInterval(ping);
      clearTimeout(expiry);
      clients.delete(raw);
      raw.off('finish', dispose);
      raw.off('close', dispose);
    }
    const ping = setInterval(() => {
      if (raw.destroyed || raw.writableEnded) return dispose();
      if (!raw.write(`event: ping\ndata: ${Date.now()}\n\n`)) {
        dispose();
        raw.destroy();
      }
    }, 15000).unref();
    // Release both timers even if the peer disconnected before the listeners were attached.
    const expiry = setTimeout(() => {
      dispose();
      raw.end();
    }, 5 * 60000).unref();
    clients.set(raw, { dispose, operator });
    raw.once('finish', dispose);
    raw.once('close', dispose);
    if (raw.destroyed || raw.writableEnded) dispose();
  });
  if (config.webRoot && existsSync(config.webRoot)) {
    await app.register(staticPlugin, { root: config.webRoot });
  }
  app.addHook('preClose', async () => {
    closing = true;
    previews.closeAll();
    remote.stop();
    for (const [client, { dispose }] of clients) {
      dispose();
      client.end();
    }
  });
  app.addHook('onClose', async () => {
    clearInterval(revisionTimer);
    clearInterval(historyCleanup);
    if (notifyTimer) clearTimeout(notifyTimer);
    await coordination?.close();
    executions?.detach();
    await summaries?.close();
    store.close();
  });
  return { app, store, remote };
}
