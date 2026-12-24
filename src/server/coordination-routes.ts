import { attachmentDecision, artifactArgs } from '../shared/artifact-handoff.js';
import { directLocalRequest } from './direct-local.js';
import { dotInput } from './dot/binding.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { agentCommand, enrollmentSchema, permissionDecision } from '../shared/coordination.js';
import { Coordination, CoordinationError } from './coordination.js';

export function coordinationRoutes(
  app: FastifyInstance,
  service: Coordination,
  operator: (req: FastifyRequest) => Promise<boolean>,
) {
  app.post('/api/coordination/agent', { bodyLimit: 64000 }, async (req) => {
    if (req.headers.origin || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip))
      throw new CoordinationError('The participant helper requires a local connection.', 403);
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '');
    return service.command(match?.[1] ?? '', () => {
      const parsed = agentCommand.safeParse(req.body);
      if (parsed.success) return parsed.data;
      if (parsed.error.issues.some((i) => i.path[0] === 'to'))
        throw new CoordinationError('Provide the recipient’s native Codex thread UUID.', 400);
      const fields = parsed.error.issues
        .map((i) => i.path.join('.'))
        .filter(Boolean)
        .join(', ');
      throw new CoordinationError(
        'Invalid coordination request' +
          (fields ? ' fields: ' + fields : '') +
          '. Use the helper help command.',
        400,
      );
    });
  });
  const check = async (req: FastifyRequest) => {
    if (!(await operator(req))) throw new CoordinationError('Operator access required.', 403);
  };
  app.post('/api/coordination/dot', { bodyLimit: 20000 }, async (req) => {
    if (req.headers.origin || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip))
      throw new CoordinationError('Dot requires a local connection.', 403);
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '');
    const input = dotInput.parse(req.body);
    if (Object.hasOwn(artifactArgs, input.op) && !directLocalRequest(req))
      throw new CoordinationError('Local artifact connection required.', 403);
    return service.dotRequest(token?.[1] ?? '', input);
  });
  if (service.supportsArtifacts) {
    app.post(
      '/api/coordination/dot-attachment-review',
      { preHandler: check, bodyLimit: 2048 },
      async (req) => {
        if (
          !directLocalRequest(req) ||
          (req.headers.origin && req.headers.origin !== `${req.protocol}://${req.headers.host}`)
        )
          throw new CoordinationError('Direct local operator required.', 403);
        if (!service.artifacts) throw new CoordinationError('Artifact handoff disabled.', 404);
        return service.reviewAttachment(attachmentDecision.parse(req.body));
      },
    );
  }
  app.post('/api/coordination/dot-permission', { preHandler: check }, async (req) => {
    if (!directLocalRequest(req))
      throw new CoordinationError('Change permissions on the original machine.', 403);
    return service.dotPermission(permissionDecision.parse(req.body));
  });
  app.post('/api/coordination/dot-decision', { preHandler: check }, async (req) => {
    const { group, seq, action, compact } = z
      .strictObject({
        group: z.uuid(),
        seq: z.int().positive(),
        action: z.enum(['approve', 'reject']),
        compact: z.boolean().optional(),
      })
      .parse(req.body);
    return service.dotDecision(group, seq, action, compact);
  });
  app.get('/api/coordination', { preHandler: check }, async (req) => {
    if (Object.hasOwn(req.query as object, 'dot')) {
      const q = z
        .strictObject({ dot: z.uuid(), before: z.coerce.number().int().positive().optional() })
        .parse(req.query);
      return service.dotReview(q.dot, q.before);
    }
    if (z.object({ workspaces: z.literal('1').optional() }).parse(req.query).workspaces)
      return { workspaces: service.workspaceChoices() };
    const view = service.view(
      z
        .object({
          group: z.union([z.uuid(), z.literal('new')]).optional(),
          thread: z.uuid().optional(),
        })
        .parse(req.query),
    );
    if (
      directLocalRequest(req) &&
      view.group &&
      view.dot?.mode === 'review' &&
      (!req.headers.origin || req.headers.origin === `${req.protocol}://${req.headers.host}`)
    )
      view.artifacts = service.artifacts?.pending(view.group);
    return view;
  });
  app.get('/api/coordination/candidates', { preHandler: check }, async (req) => {
    const { search, thread, available } = z
      .object({
        search: z.string().max(200).default(''),
        thread: z.uuid().optional(),
        available: z.literal('1').optional(),
      })
      .parse(req.query);
    return service.candidates(search, thread, !!available);
  });
  app.post('/api/coordination/enroll', { preHandler: check }, async (req) =>
    service.enroll(enrollmentSchema.parse(req.body)),
  );
  app.post('/api/coordination/workspace', { preHandler: check }, async (req) => {
    const body = z
      .strictObject({
        group: z.uuid(),
        coordinator: z.uuid(),
        cwd: z.string().min(1).max(4000),
        action: z.enum(['claim', 'release', 'return']),
        execution: z.uuid().optional(),
      })
      .parse(req.body);
    return service.coordinatorWorkspace(
      body.group,
      body.coordinator,
      body.cwd,
      body.action,
      body.execution,
    );
  });
  app.post('/api/coordination/manage', { preHandler: check }, async (req) => {
    const body = z
      .strictObject({
        group: z.uuid(),
        op: z.enum(['pause', 'resume', 'revoke', 'release']),
        execution: z
          .string()
          .regex(/^(spool:)?[a-f0-9-]{36}$/i)
          .optional(),
      })
      .parse(req.body);
    return service.manage(body.group, body.op, body.execution);
  });
}
