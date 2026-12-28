// Per-run stdio tools for network-isolated participants. Only the runner picks
// the role, helper configuration, and worker assignment. The service checks
// the enrolled capability on each call, including calls after revocation.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { z } from 'zod';
const [binding, role] = process.argv.slice(2);
const cli = fileURLToPath(new URL('./codex-status-coordinate.mjs', import.meta.url));
const lead = role === 'coordinator';
const serverName = lead ? 'codex_status_lead' : 'codex_status_worker';
const field = z.string().trim().min(1).max(800);
const ref = {
  task: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/),
  revision: z.int().positive().max(1000000),
};
const definitions = new Map();
function tool(name, description, fields, readOnlyHint, encode) {
  const schema = z.strictObject(fields);
  const inputSchema = z.toJSONSchema(schema, { target: 'draft-7' });
  delete inputSchema.$schema;
  definitions.set(name, {
    meta: {
      name,
      description,
      inputSchema,
      annotations: { readOnlyHint, destructiveHint: false, openWorldHint: false },
    },
    schema,
    encode,
  });
}
tool('probe', 'Verify the scoped connection.', {}, true, () => [['probe']]);
if (lead) {
  const requestKey = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/);
  const decision = z.string().regex(/^q-[0-9a-f]{32}$/);
  tool(
    'resolve_question',
    'Answer a live worker decision using the brief and prior decisions first. Supply one answer per question in order. Copy the listed zero-based option or use text only when allowed. Never guess consent, approve permissions or change scope.',
    {
      decision,
      answers: z
        .array(
          z.union([
            z.strictObject({ option: z.int().nonnegative() }),
            z.strictObject({ text: z.string().trim().min(1).max(2000) }),
          ]),
        )
        .min(1)
        .max(16),
    },
    false,
    (a) => [['resolve-question', a.decision], JSON.stringify(a.answers)],
  );
  tool(
    'escalate_question',
    'Forward only a still-unresolved, shareable live worker decision to Dot. Check brief and decisions first. Read dot_context only for missing context. Never forward secrets or private paths.',
    { decision },
    false,
    (a) => [['escalate-question', a.decision]],
  );
  tool(
    'dot_context',
    'Recover one original brief, decisions and assignments, or list open commitments. Use nextBefore to page.',
    { key: requestKey.optional(), before: z.int().positive().optional() },
    true,
    (a) => [['dot-context', ...(a.key ? [a.key] : a.before ? ['before', String(a.before)] : [])]],
  );
  tool(
    'dot_note',
    'Save a concise replacement checkpoint of requirements, decisions and remaining work for this request. No secrets.',
    { key: requestKey, text: field },
    false,
    (a) => [['dot-note', a.key], a.text],
  );
  tool(
    'inspect',
    'Read compact enrolled recipients and holds. Use nextOffset for more.',
    { offset: z.int().nonnegative().optional() },
    true,
    (a) => [['inspect', String(a.offset ?? 0)]],
  );
  tool(
    'compact_self',
    'Queue native compaction of this coordinator for the next idle boundary. Call only on explicit request. Reuse the same key on retry. Completion is confirmed separately.',
    { key: requestKey },
    false,
    (a, b) => {
      // reportTool.bind pins this run to <thread>/<group>/access.json.
      if (!isAbsolute(b.config) || basename(b.config) !== 'access.json') throw Error();
      const groupDir = dirname(b.config);
      z.uuid().parse(basename(groupDir));
      const thread = z.uuid().parse(basename(dirname(groupDir)));
      return [['compact', thread, a.key]];
    },
  );
  const requires = z.array(z.strictObject(ref)).min(1).max(8).optional();
  tool('profiles', 'List approved profiles. Creation requires autoBase.', {}, true, () => [
    ['profiles'],
  ]);
  tool(
    'creation',
    'Reconcile the same creation key before any retry.',
    { key: requestKey },
    true,
    (a) => [['creation', a.key]],
  );
  tool(
    'create',
    'Only for a defined responsibility with no suitable existing owner. Use a listed autoBase profile and one stable key. Never duplicate an uncertain request.',
    {
      key: requestKey,
      role: z.enum(['worker', 'integration']),
      name: z.string().trim().min(1).max(100),
      profile: requestKey,
      ...ref,
      requires,
      text: z.string().trim().min(1).max(12000),
      reporting: z.enum(['routine', 'substantial']).optional(),
    },
    false,
    (a) => [
      [
        'create',
        a.key,
        a.role,
        a.name,
        '@new',
        a.profile,
        a.task,
        String(a.revision),
        a.reporting ?? 'substantial',
        ...(a.requires ? [JSON.stringify(a.requires)] : []),
      ],
      a.text,
    ],
  );
  tool(
    'submit',
    'Delegate to one enrolled owner. For Dot supply requestKey to link and notify in this same call. Retry only with identical input.',
    {
      to: z.uuid(),
      requestKey: requestKey.optional(),
      requires,
      ...ref,
      text: z.string().trim().min(1).max(12000),
      reporting: z.enum(['routine', 'substantial']).optional(),
    },
    false,
    (a) => [
      [
        'submit',
        a.to,
        a.task,
        String(a.revision),
        a.reporting ?? 'substantial',
        ...(a.requires || a.requestKey ? [a.requires ? JSON.stringify(a.requires) : ''] : []),
        ...(a.requestKey ? [a.requestKey] : []),
      ],
      a.text,
    ],
  );
  tool('accept', 'Accept a checked current revision with evidence.', ref, false, (a) => [
    ['accept', a.task, String(a.revision)],
  ]);
  tool(
    'dot_result',
    'Share a short Dot note. Token usage is automatic. Include task and revision only when delegated. Never include credentials or private paths.',
    {
      key: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/),
      status: z.enum(['delegated', 'completed', 'blocked', 'question', 'failed']),
      text: field,
      task: ref.task.optional(),
      revision: ref.revision.optional(),
    },
    false,
    (a) => {
      const link = a.status === 'delegated';
      if (link !== !!a.task || link !== !!a.revision) throw Error();
      return [
        ['dot-result', a.key, a.status, ...(link ? [a.task, String(a.revision)] : [])],
        a.text,
      ];
    },
  );
} else {
  tool(
    'report',
    'Report the assigned revision to the project lead. Use none where appropriate.',
    {
      status: z.enum(['ready', 'result', 'question', 'blocked']),
      commit: z
        .string()
        .regex(/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/)
        .nullable(),
      behavior: field,
      branch: field,
      worktree: field,
      tests: field,
      evidence: field,
      dependencies: field,
      blockers: field,
    },
    false,
    (a, b) => [['report', b.task, String(b.revision)], JSON.stringify(a)],
  );
}
function call(params) {
  try {
    const def = definitions.get(params?.name);
    if (!def) throw Error();
    const target = JSON.parse(readFileSync(binding, 'utf8'));
    if (lead !== (target.role === 'coordinator')) throw Error();
    const [args, input = ''] = def.encode(def.schema.parse(params.arguments ?? {}), target);
    const text = execFileSync(process.execPath, [cli, ...args], {
      env: { CODEX_STATUS_COORD_CONFIG: target.config },
      input,
      stdio: ['pipe', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 20000,
      maxBuffer: 65536,
    }).trim();
    return { content: [{ type: 'text', text }] };
  } catch {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: 'Coordination call failed. Check fields, original receipt and enrollment before retrying.',
        },
      ],
    };
  }
}
for await (const line of createInterface({ input: process.stdin })) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    continue;
  }
  if (msg?.id == null) continue;
  const { id, method, params } = msg;
  const result =
    method === 'initialize'
      ? {
          protocolVersion: params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: serverName, version: '1.0.0' },
        }
      : method === 'ping'
        ? {}
        : method === 'tools/list'
          ? { tools: [...definitions.values()].map((d) => d.meta) }
          : method === 'tools/call'
            ? call(params)
            : undefined;
  console.log(
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      ...(result ? { result } : { error: { code: -32601, message: 'Unknown method' } }),
    }),
  );
}
