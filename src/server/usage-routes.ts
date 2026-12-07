import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { Collector } from './usage-watch/collector.js';
import { ControlPanel, ControlError } from './usage-watch/control.js';
import { validateConfig } from './usage-watch/config.js';
import { existingReadings, watchPaths } from './usage-watch/existing.js';

export interface UsageConfig {
  directory: string;
  configureWidget?: (action: 'enable' | 'disable') => Promise<{ ok: boolean; message: string }>;
  watch?: ReturnType<typeof watchPaths>;
}

export function usageRoutes(
  app: FastifyInstance,
  options: UsageConfig,
  auth: {
    operator: (req: FastifyRequest) => Promise<boolean>;
    isRemote: (req: FastifyRequest) => boolean;
  },
) {
  const canUseWidget = (req: FastifyRequest) =>
    !!options.configureWidget &&
    !auth.isRemote(req) &&
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip);
  const file = join(options.directory, 'config.json');
  function start() {
    let input = {};
    try {
      input = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const config = validateConfig(input);
    const collector = new Collector(config, options.directory);
    const control = new ControlPanel(config, collector, file, options.directory);
    collector.start();
    return { collector, control };
  }
  let monitor: ReturnType<typeof start> | undefined;
  const running = () => (monitor ??= start());
  app.addHook('onListen', async () => {
    try {
      running();
    } catch {
      app.log.warn('Usage monitor configuration could not be loaded');
    }
  });
  app.addHook('onClose', async () => {
    monitor?.control.close();
    await monitor?.collector.stop();
  });
  app.register(async (routes) => {
    routes.addHook('preHandler', async (req, reply) => {
      if (!(await auth.operator(req)))
        return reply.code(403).send({ error: 'Operator access required.' });
      if (auth.isRemote(req) && req.routeOptions.url !== '/api/usage')
        return reply
          .code(403)
          .send({ error: 'Manage usage accounts through a direct machine connection.' });
    });
    routes.setErrorHandler((error, _req, reply) => {
      if (error instanceof ControlError)
        return reply.code(error.status).send({ error: error.message });
      if (error instanceof z.ZodError)
        return reply.code(400).send({ error: 'Invalid usage request.' });
      return reply.code(503).send({
        error:
          'Could not access the usage monitor. Check the service’s usage configuration and private storage.',
      });
    });
    routes.get('/api/usage', async (req) => {
      const { collector, control } = running();
      const state = collector.snapshot();
      return {
        ...state,
        settings: control.settings(),
        desktopWidget: canUseWidget(req),
        login: auth.isRemote(req) ? undefined : control.loginStatus(),
        watch: await existingReadings(options.watch ?? watchPaths(), state.serverTime),
      };
    });
    const post = { bodyLimit: 4096 };
    routes.post('/api/usage/widget', post, async (req, reply) => {
      if (!canUseWidget(req) || !options.configureWidget)
        return reply
          .code(403)
          .send({ error: 'Use a direct connection to the installed Linux service.' });
      const { action } = z.strictObject({ action: z.enum(['enable', 'disable']) }).parse(req.body);
      const result = await options.configureWidget(action);
      return result.ok
        ? { message: result.message }
        : reply.code(409).send({ error: result.message });
    });
    routes.post('/api/usage/refresh', post, async (_req, reply) => {
      const result = running().collector.manualRefresh();
      if (!result.accepted)
        return reply
          .header('Retry-After', result.retryAfter)
          .code(429)
          .send({ error: 'Wait for the refresh cooldown.' });
      return result;
    });
    routes.post('/api/usage/settings', post, async (req) =>
      running().control.saveSettings(req.body),
    );
    routes.post('/api/usage/pause', post, async (req) => {
      const { paused } = z.strictObject({ paused: z.boolean() }).parse(req.body);
      const { collector } = running();
      collector.paused = paused;
      if (!paused) collector.tick();
      return { paused };
    });
    routes.post('/api/usage/accounts', post, async (req) =>
      running().control.addAccount(z.strictObject({ alias: z.string() }).parse(req.body)),
    );
    routes.post<{ Params: { id: string } }>('/api/usage/accounts/:id', post, async (req) =>
      running().control.changeAccount(req.params.id, req.body),
    );
    routes.get('/api/usage/login', async () => running().control.loginStatus());
    routes.post('/api/usage/login', post, async (req) => {
      const body = z
        .union([
          z.strictObject({ action: z.literal('cancel') }),
          z.strictObject({ accountId: z.string() }),
        ])
        .parse(req.body);
      const { control } = running();
      if ('action' in body) return control.cancelLogin();
      return control.startLogin(body.accountId);
    });
    routes.post('/api/usage/reset', post, async (req, reply) => {
      const { accountId } = z.strictObject({ accountId: z.string() }).parse(req.body);
      if (!running().collector.manualReset(accountId))
        return reply.code(409).send({ error: 'No eligible reset is available for this account.' });
      return reply.code(202).send({ queued: true });
    });
  });
}
