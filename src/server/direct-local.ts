import type { FastifyRequest } from 'fastify';

export function directLocalRequest(req: FastifyRequest) {
  let host = '';
  try {
    host = new URL('http://' + req.headers.host).hostname;
  } catch {
    return false;
  }
  return (
    ['127.0.0.1', 'localhost', '[::1]'].includes(host) &&
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip) &&
    !['x-codex-remote-internal', 'forwarded', 'x-forwarded-for', 'cf-connecting-ip'].some(
      (name) => req.headers[name],
    )
  );
}
