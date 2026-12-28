// Optional integration check against a locally installed Codex. No real project,
// authentication, persisted thread or turn/start is used.
import { ActiveSessionRpc } from '../src/collector/app-server.js';
import { reportTool } from '../src/collector/coordination-helper.js';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
const root = mkdtempSync(join(tmpdir(), 'coord-check-')),
  cwd = join(root, 'project');
process.env.CODEX_HOME = join(root, 'home');
mkdirSync(process.env.CODEX_HOME);
mkdirSync(cwd);
const rpc = new ActiveSessionRpc(),
  leadRpc = new ActiveSessionRpc();
const seen: any[] = [];
const key = 'boundary-1';
const queued = { seq: 5, task: key, revision: 1, state: 'queued', execution: null, accepted: 0 };
const target = { task: 'FAKE', revision: 2 };
const tool = reportTool(join(root, 'spool'), JSON.stringify(target));
const lead = reportTool(join(root, 'spool'), JSON.stringify({ role: 'coordinator' }));
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (req.url !== '/api/coordination/agent' || req.headers.authorization !== 'Bearer fake') {
    res.writeHead(403).end();
    return;
  }
  const body = JSON.parse(Buffer.concat(chunks).toString());
  seen.push(body);
  res
    .writeHead(200, { 'content-type': 'application/json' })
    .end(JSON.stringify(body.op === 'compact' ? queued : { seq: 4 }));
});
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  await rpc.connect(tool.config, cwd);
  const response = await rpc.request('thread/start', {
    cwd,
    approvalPolicy: 'never',
    sandbox: 'workspace-write',
    ephemeral: true,
  });
  const write = await rpc.request('command/exec', {
    cwd,
    command: [
      process.execPath,
      '-e',
      "require('node:fs').writeFileSync('test.txt','ok',{flag:'wx'})",
    ],
    sandboxPolicy: { ...response.sandbox, excludeSlashTmp: true, excludeTmpdirEnvVar: true },
    timeoutMs: 5000,
    outputBytesCap: 512,
  });
  assert.equal(write.exitCode, 0, write.stderr);
  const threadId = response.thread.id;
  const dir = join(root, threadId, randomUUID());
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'access.json'),
    JSON.stringify({ service: 'http://127.0.0.1:' + addr.port, token: 'fake' }),
  );
  const call = (name: string, args: object) =>
    rpc.request('mcpServer/tool/call', {
      threadId,
      server: 'codex_status_worker',
      tool: name,
      arguments: args,
    });
  assert.equal(response.sandbox.networkAccess, false);
  await tool.bind(rpc, join(dir, 'coordinate'));
  assert.equal((await call('compact_self', { key })).isError, true);
  const report = {
    status: 'result',
    behavior: 'fixture',
    branch: 'none',
    worktree: 'example',
    commit: null,
    tests: 'none',
    evidence: 'test',
    dependencies: 'none',
    blockers: 'none',
  };
  const result = await call('report', report);
  assert.equal(result.content[0].text, '{"seq":4}');
  assert.deepEqual(seen, [{ op: 'probe' }, { op: 'report', ...target, report }]);
  tool.close();
  assert.equal((await call('probe', {})).isError, true);
  assert.equal(seen.length, 2);
  await leadRpc.connect(lead.config, cwd);
  const next = await leadRpc.request('thread/start', {
    cwd,
    approvalPolicy: 'never',
    sandbox: 'workspace-write',
    ephemeral: true,
  });
  const leadId = next.thread.id;
  const leadDir = join(root, leadId, randomUUID());
  mkdirSync(leadDir, { recursive: true });
  writeFileSync(
    join(leadDir, 'access.json'),
    JSON.stringify({ service: 'http://127.0.0.1:' + addr.port, token: 'fake' }),
  );
  await lead.bind(leadRpc, join(leadDir, 'coordinate'));
  const leadCall = (tool: string, args: object) =>
    leadRpc.request('mcpServer/tool/call', {
      threadId: leadId,
      server: 'codex_status_lead',
      tool,
      arguments: args,
    });
  const submit = { to: threadId, task: 'CHECK', revision: 1, text: 'Run tests.' };
  const resultNote = {
    key: 'record',
    task: 'CHECK',
    revision: 1,
    status: 'delegated',
    text: 'Delegated.',
  };
  const decision = 'q-' + 'a'.repeat(32);
  const answers = [{ option: 0 }, { text: 'Use the test project' }];
  await leadCall('resolve_question', { decision, answers });
  await leadCall('escalate_question', { decision });
  await leadCall('inspect', {});
  await leadCall('submit', submit);
  await leadCall('dot_result', resultNote);
  await leadCall('accept', { task: 'CHECK', revision: 1 });
  for (const args of [
    {},
    { key: 'bad key' },
    { key: 'x'.repeat(65) },
    { key, to: threadId },
    { key, threadId },
  ])
    assert.equal((await leadCall('compact_self', args)).isError, true);
  const compact = await leadCall('compact_self', { key });
  assert.deepEqual(JSON.parse(compact.content[0].text), queued);
  assert.deepEqual(seen.slice(2), [
    { op: 'probe' },
    { op: 'resolve-question', decision, answers },
    { op: 'escalate-question', decision },
    { op: 'inspect', offset: 0 },
    { op: 'submit', ...submit, reporting: 'substantial' },
    { op: 'dot-result', ...resultNote },
    { op: 'accept', task: 'CHECK', revision: 1 },
    { op: 'compact', to: leadId, key },
  ]);
  console.log(
    'Verified scoped lead answers, escalation, inspect, submit, link, accept and self-compaction queuing against the mock service.',
  );
  console.log(
    'Verified native workspace-write, network off, probe and bound report, cleanup. Zero model turns.',
  );
} finally {
  leadRpc.close();
  lead.close();
  rpc.close();
  server.close();
  tool.close();
  rmSync(root, { recursive: true, force: true });
}
