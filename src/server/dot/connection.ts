import { attachmentReceipt } from '../../shared/artifact-handoff.js';
import type { Post } from './webhook.js';
import { setTimeout as delay } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { activeGrant, digest, privatePath, type Grant, type DotInput } from './binding.js';
import { attention, Events, hash, RpcError, sessionUpdates, updates } from './events.js';
import { adapter } from './server.js';
import { StatusSource } from './status.js';

export const files = z.strictObject({
  dashboard: z.string().startsWith('/'),
  spool: z.string().startsWith('/'),
  port: z.int().min(1).max(65535),
  client: z.string().startsWith('/'),
});
export type Paths = z.infer<typeof files>;

const artifactResult = z.strictObject({
  retryId: z.uuid(),
  destination: z.string().regex(/^[a-f0-9-]{36}\.artifact$/),
  receipt: attachmentReceipt.extend({
    sourceRevision: z
      .string()
      .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
      .optional(),
  }),
});
const artifactReplies = {
  propose_attachment_handoff: z.strictObject({
    retryId: z.uuid(),
    state: z.enum(['pending', 'approved', 'rejected', 'revoked']),
    expiresAt: z.iso.datetime(),
  }),
  begin_artifact_handoff: z.union([
    artifactResult.extend({
      state: z.literal('awaiting'),
      stagePath: z.string().startsWith('/').endsWith('/incoming'),
    }),
    artifactResult.extend({ state: z.enum(['staged', 'recovering', 'published']) }),
  ]),
  finalize_artifact_handoff: artifactResult.extend({ reconciled: z.boolean() }),
  get_artifact_handoff_status: artifactResult.extend({
    state: z.enum(['awaiting', 'staged', 'recovering', 'published']),
  }),
};

export function localCall(port: number, key: string) {
  return async (input: DotInput) => {
    const launch = input.op === 'start_session' || input.op === 'resume_session';
    const action = input.op === 'stop_session' || input.op === 'mark_session_done';
    const discovering =
      input.op === 'get_session_capabilities' ||
      (launch && (input.model || input.reasoningEffort || input.workload || input.serviceTier));
    const uncertain = (fallback: string) =>
      new RpcError(
        -32000,
        'retryId' in input
          ? 'Artifact transfer unconfirmed. Check get_artifact_handoff_status or retry the same call with the original retryId.'
          : launch
            ? 'Launch unconfirmed. Check get_session_status with the original target and key. Never start a replacement.'
            : input.op === 'submit'
              ? 'Submission unconfirmed. Check get_project_request with the original key. Find recent keys in get_project_status. Do not submit again.'
              : action
                ? 'Action unconfirmed. Check list_sessions for the same turn. Retry only with identical arguments.'
                : fallback,
      );
    let response: Response;
    try {
      response = await fetch('http://127.0.0.1:' + port + '/api/coordination/dot', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + key,
          'content-type': 'application/json',
          connection: 'close',
        },
        body: JSON.stringify(input),
        redirect: 'error',
        signal: AbortSignal.timeout(
          discovering
            ? 15000
            : input.op === 'answer' || input.op === 'answer_session_question'
              ? 12000
              : 8000,
        ),
      });
    } catch {
      throw uncertain('Service unreachable. Check the original key before retrying.');
    }
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      if ([400, 403, 404, 409].includes(response.status) && typeof body?.error === 'string')
        throw new RpcError(-32000, body.error);
      throw uncertain('Local service unavailable. Check the original request key.');
    }
    // A dropped response body is as ambiguous as a network timeout. Never
    // repeat mutations or treat an incomplete receipt as a successful launch.
    const receipt = await response.json().catch(() => null);
    if (
      !receipt ||
      ('retryId' in input &&
        (receipt.retryId !== input.retryId ||
          !artifactReplies[input.op].safeParse(receipt).success)) ||
      (action &&
        (receipt.task !== input.task ||
          receipt.expectedSeq !== input.expectedSeq ||
          receipt.requestId !== input.requestId ||
          (input.op === 'mark_session_done'
            ? receipt.outcome !== 'done' ||
              receipt.status !== 'completed' ||
              receipt.seq !== input.expectedSeq + 1
            : receipt.outcome === 'accepted'
              ? receipt.state !== 'running'
              : receipt.outcome !== 'already-terminal' ||
                !['ended', 'failed', 'stopped'].includes(receipt.state)))) ||
      (input.op === 'submit' && (receipt.key !== input.key || receipt.project !== input.project)) ||
      (launch &&
        (receipt.target !== input.target ||
          receipt.key !== input.key ||
          typeof receipt.turnStarted !== 'boolean'))
    )
      throw uncertain('Incomplete service reply. Check the original request key.');
    return receipt;
  };
}

export function clientConfig(url: string, keyFile: string) {
  return JSON.stringify({
    config_version: 1,
    mcp: {
      server_urls: [{ channel: 'main', url: url + '/mcp' }],
      oauth_discovery: 'disabled',
      extra_headers: { 'X-Internal-Auth': 'file:' + keyFile },
      discovery_extra_headers: { 'X-Internal-Auth': 'file:' + keyFile },
    },
  });
}

export async function connectBridgeService(
  paths: Pick<Paths, 'spool' | 'port'>,
  grant: Grant,
  serviceKey: string,
) {
  // A mode or enrollment change invalidates this bridge even if the key was reused.
  const valid = () => isDeepStrictEqual(activeGrant(paths.spool), grant);
  if (grant.tokenHash !== digest(serviceKey) || !valid()) throw Error('Dot grant unavailable.');
  const call = localCall(paths.port, serviceKey);
  // At login systemd can start both services before the dashboard starts listening.
  // Retry only the read-only readiness probe, never a submission or decision.
  for (let n = 0; ; n++) {
    try {
      const check = await call({ op: 'check', project: grant.project });
      if (check.mode !== grant.mode || !valid()) throw Error('Dot grant unavailable.');
      return { call, valid };
    } catch (error) {
      if (
        n >= 4 ||
        !(error instanceof RpcError) ||
        error.code !== -32000 ||
        !error.message.startsWith('Service unreachable.') ||
        !valid()
      )
        throw error;
      await delay(250 * 2 ** n);
    }
  }
}

export async function openBridge(paths: Paths, grant: Grant, serviceKey: string, send?: Post) {
  const state = paths.spool + '.dot';
  const { call, valid } = await connectBridgeService(paths, grant, serviceKey);
  const source = new StatusSource(paths.dashboard, grant.group, grant.project, grant, paths.spool);
  if (!source.position()) throw Error('Coordinator unavailable.');
  const owner = hash(grant.group, grant.project, grant.id, serviceKey);
  const watch = (name: typeof attention | typeof updates | typeof sessionUpdates) => {
    const path = join(
      state,
      name === sessionUpdates
        ? 'session-updates.sqlite'
        : name === updates
          ? 'results.sqlite'
          : 'attention.sqlite',
    );
    if (!existsSync(path)) writeFileSync(path, '', { mode: 0o600, flag: 'wx' });
    privatePath(path);
    return new Events(source, path, owner, send, undefined, undefined, name);
  };
  const events = watch(attention),
    results = watch(updates),
    sessions = source.canRequestPermissions ? watch(sessionUpdates) : undefined;
  const auth = randomBytes(32).toString('base64url');
  const app = adapter(source, auth, events, { call, valid, updates: results, sessions });
  const work = mkdtempSync(join(state, 'runtime-' + process.pid + '-'));
  const keyFile = join(work, 'header.key'),
    config = join(work, 'client.yaml');
  writeFileSync(keyFile, auth, { mode: 0o600, flag: 'wx' });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  writeFileSync(config, clientConfig(address, keyFile), { mode: 0o600, flag: 'wx' });
  let pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (!pending && valid())
      pending = Promise.allSettled([events.tick(), results.tick(), sessions?.tick()])
        .then((items) => {
          if (items.some((r) => r.status === 'rejected'))
            console.warn('Dot event source unavailable.');
        })
        .finally(() => {
          pending = undefined;
        });
  }, 2000);
  return {
    address,
    config,
    work,
    async close() {
      clearInterval(timer);
      await app.close();
      await pending;
      events.close();
      results.close();
      sessions?.close();
      source.close();
      rmSync(work, { recursive: true, force: true });
    },
  };
}

export async function runTunnel(
  paths: Paths,
  grant: Grant,
  serviceKey: string,
  tunnel: string,
  secretPath: string,
) {
  const bridge = await openBridge(paths, grant, serviceKey);
  // Delegate only the ephemeral MCP header. Never forward the environment of the dashboard.
  const child = spawn(
    paths.client,
    [
      'run',
      '--config',
      bridge.config,
      '--control-plane.api-key',
      'file:' + secretPath,
      '--health.listen-addr',
      '127.0.0.1:0',
      '--health.url-file',
      join(bridge.work, 'health'),
    ],
    {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: bridge.work,
        CONTROL_PLANE_TUNNEL_ID: tunnel,
        ...Object.fromEntries(
          Object.entries(process.env).filter(([k]) => /^(https?_proxy|no_proxy)$/i.test(k)),
        ),
      },
      stdio: 'ignore',
    },
  );
  let stopping = false;
  const stop = () => {
    stopping = true;
    child.kill('SIGTERM');
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    await once(child, 'exit');
    if (!stopping)
      throw Error(
        'Tunnel client stopped. Verify the restricted key, network and tunnel association.',
      );
  } finally {
    await bridge.close();
  }
}
