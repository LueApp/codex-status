import type { FastifyInstance } from 'fastify';
import type { createAuth } from './auth.js';
import { Previews, PreviewError } from './previews.js';

export function previewRoutes(
  app: FastifyInstance,
  auth: ReturnType<typeof createAuth>,
  previews: Previews,
) {
  const actions: [string, (id: string, resource: string, body: unknown) => unknown][] = [
    ['/api/previews', (_id, _resource, body) => previews.create(body)],
    [
      '/api/previews/:id/close',
      (id) => {
        previews.close(id);
        return { ok: true };
      },
    ],
    ['/api/previews/:id/http', (id, _resource, body) => previews.http(id, body)],
    ['/api/previews/:id/http/:resource/read', (id, resource) => previews.readHTTP(id, resource)],
    [
      '/api/previews/:id/http/:resource/close',
      (id, resource) => {
        previews.closeHTTP(id, resource);
        return { ok: true };
      },
    ],
    ['/api/previews/:id/ws', (id, _resource, body) => previews.ws(id, body)],
    ['/api/previews/:id/ws/:resource/read', (id, resource) => previews.readWS(id, resource)],
    [
      '/api/previews/:id/ws/:resource/send',
      (id, resource, body) => previews.sendWS(id, resource, body),
    ],
    [
      '/api/previews/:id/ws/:resource/close',
      (id, resource) => {
        previews.closeWS(id, resource);
        return { ok: true };
      },
    ],
  ];
  for (const [path, action] of actions)
    app.post(path, { bodyLimit: 3 * 1024 * 1024 }, async (req, reply) => {
      if (!(await auth.operator(req)))
        return reply.code(403).send({ error: 'Operator access on the original PC is required.' });
      const params = req.params as { id?: string; resource?: string };
      try {
        return await action(params.id ?? '', params.resource ?? '', req.body);
      } catch (error) {
        if (error instanceof PreviewError)
          return reply.code(error.status).send({ error: error.message });
        throw error;
      }
    });
}
