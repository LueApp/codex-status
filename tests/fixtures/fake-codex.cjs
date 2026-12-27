#!/usr/bin/env node
const fs = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const readline = require('node:readline');
const { createHash, randomUUID } = require('node:crypto');
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const args = process.argv.slice(2);

if (args[0] === 'app-server' && args[1] === 'generate-ts') {
  const dir = join(args[args.indexOf('--out') + 1], 'v2');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    join(dir, 'TurnStartParams.ts'),
    process.env.CODEX_STATUS_FIXTURE_LEGACY
      ? 'serviceTier?: string | null'
      : 'serviceTierForTurn?: string | null',
  );
  process.exit(0);
}
if (args[0] === 'app-server') {
  let threadId = id;
  let cwd = process.env.CODEX_STATUS_FIXTURE_CWD;
  let sandbox;
  let selectedModel;
  let selectedServiceTier;
  let resumed = false;
  let activeTurn = null;
  let coordinationHelper;
  const spec = args.find((a) => /^mcp_servers\.codex_status_(worker|lead)=/.test(a));
  const reportTool = spec && JSON.parse(/args=(\[.*\]),required=true/.exec(spec)[1]);
  const useTool = (name, input = {}) => {
    const result = require('node:child_process').spawnSync(process.execPath, reportTool, {
      input:
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: input },
        }) + '\n',
      encoding: 'utf8',
      timeout: 6500,
    });
    return JSON.parse(result.stdout).result;
  };
  let activePrompt = '';
  const evidenceChoice = {
    title:
      'Check the private local evidence file at `/home/fixture/canary/trace.log` and report only non-secret results?',
    options: ['Check locally', 'Skip'],
  };
  const stackChoice = {
    title:
      'Your no-force-push instructions still apply. Should I make one local merge of the corrected upgrade branch into the stacked feature branch and push normally? Both MRs stay drafts with main untouched.',
    options: [
      'Allow one local branch integration only',
      'Keep the feature branch on its current base',
    ],
  };
  let finishTimer;
  let keepAlive;
  let attempts = 0;
  const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
  const respond = (request, result) => send({ id: request.id, result });
  const recordTurn = (request) => {
    const params = request.params ?? {};
    cwd = params.cwd ?? cwd;
    const text = (params.input ?? [])
      .filter((entry) => entry.type === 'text')
      .map((entry) => entry.text)
      .join('\n');
    activePrompt = text;
    const model = params.model ?? selectedModel;
    const effort = params.effort;
    const serviceTier = Object.hasOwn(params, 'serviceTier')
      ? params.serviceTier
      : selectedServiceTier;
    if (
      !params.serviceTierForTurn &&
      serviceTier !== undefined &&
      serviceTier !== null &&
      serviceTier !== 'fast'
    )
      throw new Error('Unsupported fixture service tier');
    const imageInputs = (params.input ?? []).filter((entry) => entry.type === 'localImage');
    const callArgs = ['exec', ...(resumed ? ['resume', threadId] : []), '-C', cwd];
    if (model) callArgs.push('--model', model);
    if (effort) callArgs.push('-c', `model_reasoning_effort="${effort}"`);
    if (sandbox === 'danger-full-access')
      callArgs.push('--dangerously-bypass-approvals-and-sandbox');
    else if (sandbox) callArgs.push('--sandbox', sandbox);
    for (const image of imageInputs) callArgs.push('--image', image.path);
    if (process.env.CODEX_STATUS_FIXTURE_RECORD) {
      fs.appendFileSync(
        process.env.CODEX_STATUS_FIXTURE_RECORD,
        JSON.stringify({
          args: callArgs,
          ...(serviceTier !== undefined ? { serviceTier } : {}),
          cwd,
          promptHash: createHash('sha256').update(text).digest('hex'),
          progressRequested: text.endsWith('</codex_status_reporting>'),
          planRunId: /<codex_status_plan run="([a-f0-9-]+)">/.exec(text)?.[1],
        }) + '\n',
      );
    }
  };
  const lineReader = readline.createInterface({ input: process.stdin });
  lineReader.on('line', async (line) => {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return;
    }
    if (request.id === undefined) return;
    if (request.id === 'live-decision' && !request.method) {
      const a = request.result?.answers;
      const green = activePrompt.startsWith('ASK_NATIVE_GREEN');
      const ok =
        a.format?.answers?.[0] === (green ? 'CSV' : 'JSON') &&
        a.case?.answers?.[0] === (green ? 'green trace' : 'red trace');
      if (ok && activePrompt.startsWith('ASK_NATIVE_STANDALONE'))
        send({
          method: 'item/completed',
          params: {
            threadId,
            turnId: activeTurn,
            item: {
              id: 'confirmed',
              type: 'agentMessage',
              phase: 'final_answer',
              text: 'Confirmed choice',
            },
          },
        });
      send({
        method: 'turn/completed',
        params: { threadId, turn: { id: activeTurn, status: ok ? 'completed' : 'failed' } },
      });
      activeTurn = null;
      return;
    }
    if (request.id === 'fixture-question' && !request.method) {
      if (!activeTurn) return;
      const ok =
        request.result?.answers?.platform?.answers?.[0] === 'Desktop sk-fixture123456789' &&
        request.result?.answers?.detail?.answers?.[0] === 'My own answer' &&
        request.result?.answers?.code?.answers?.[0] === 'private fixture value';
      send({ method: 'serverRequest/resolved', params: { threadId, requestId: request.id } });
      send({
        method: 'turn/completed',
        params: {
          threadId,
          turn: {
            id: activeTurn,
            status: ok ? 'completed' : 'failed',
            error: ok ? null : { message: 'Wrong native answers' },
          },
        },
      });
      activeTurn = null;
      return;
    }
    const params = request.params ?? {};
    if (process.env.CODEX_STATUS_FIXTURE_RPC_LOG)
      fs.appendFileSync(
        process.env.CODEX_STATUS_FIXTURE_RPC_LOG,
        JSON.stringify({ method: request.method, params }) + '\n',
      );
    switch (request.method) {
      case 'initialize':
        respond(request, {});
        break;
      case 'account/read':
        respond(request, {
          userId: 'fixture-private-user',
          account: { type: 'chatgpt', planType: 'pro' },
        });
        break;
      case 'configRequirements/read':
        respond(request, { requirements: null });
        break;
      case 'experimentalFeature/list':
        respond(request, {
          data: [
            {
              name: 'fast_mode',
              enabled: !(params.threadId && fs.existsSync(join(cwd, 'disable-fast'))),
            },
          ],
        });
        break;
      case 'account/rateLimits/read': {
        const accountRoot = process.env.CODEX_STATUS_FIXTURE_CWD ?? cwd;
        const bucket = {
          planType: 'pro',
          individualLimit: fs.existsSync(join(accountRoot, 'fast-included'))
            ? { limit: '0', unit: 'credit' }
            : null,
          credits: {
            hasCredits:
              fs.existsSync(join(accountRoot, 'credits')) ||
              fs.existsSync(join(cwd, 'late-credits')),
            unlimited: false,
          },
          spendControlReached: !!params.threadId && fs.existsSync(join(cwd, 'block-spend')),
          rateLimitReachedType: null,
        };
        respond(request, {
          accountId:
            params.threadId && fs.existsSync(join(cwd, 'switch-account'))
              ? 'fixture-private-other'
              : 'fixture-private-account',
          ordinaryUsageAllowed: !fs.existsSync(join(accountRoot, 'deny-ordinary')),
          rateLimits: bucket,
          rateLimitsByLimitId: { codex: bucket },
        });
        break;
      }
      case 'model/list':
        respond(request, {
          data: [
            {
              model: 'fixture-model',
              displayName: 'Fixture model',
              serviceTiers: [{ id: 'priority', name: 'Fast' }],
              isDefault: true,
              defaultReasoningEffort: 'medium',
              supportedReasoningEfforts: [
                { reasoningEffort: 'medium' },
                { reasoningEffort: 'high' },
              ],
            },
          ],
          nextCursor: null,
        });
        break;
      case 'config/read':
        respond(request, {
          config: {
            model: 'fixture-custom',
            model_reasoning_effort: 'high',
            service_tier: 'fast',
            ...(process.env.CODEX_STATUS_FIXTURE_COORD_ROOT
              ? { private_metadata: 'must-not-leak' }
              : { api_key: 'must-not-leak' }),
          },
        });
        break;
      case 'thread/list':
        respond(request, {
          data:
            params.parentThreadId === threadId &&
            activePrompt.startsWith('WAIT_FOR_STOP_WITH_WORKER')
              ? [
                  {
                    id: 'fixture-child',
                    parentThreadId: threadId,
                    status: { type: 'active', activeFlags: ['waitingOnUserInput'] },
                  },
                ]
              : [],
          nextCursor: null,
        });
        break;
      case 'thread/read':
        if (
          process.env.CODEX_STATUS_FIXTURE_COORD_ROOT &&
          fs.existsSync(
            join(process.env.CODEX_STATUS_FIXTURE_COORD_ROOT, 'unavailable-' + params.threadId),
          )
        ) {
          send({ id: request.id, error: { code: -32000, message: 'Thread unavailable' } });
          break;
        }
        respond(request, {
          thread: {
            id: params.threadId,
            cwd,
            name: 'Fixture saved session',
            status: { type: fs.existsSync(join(cwd, 'active-thread')) ? 'active' : 'idle' },
            turns:
              params.includeTurns && process.env.CODEX_STATUS_FIXTURE_HISTORY_FILE
                ? (JSON.parse(
                    fs.readFileSync(process.env.CODEX_STATUS_FIXTURE_HISTORY_FILE, 'utf8'),
                  )[params.threadId] ?? [])
                : [],
          },
        });
        break;
      case 'thread/start':
        threadId = process.env.CODEX_STATUS_FIXTURE_COORD_ROOT ? randomUUID() : id;
        cwd = params.cwd ?? cwd;
        sandbox = params.sandbox;
        selectedModel = params.model ?? 'fixture-model';
        selectedServiceTier = params.serviceTier;
        resumed = false;
        respond(request, {
          thread: { id: threadId, cwd, name: 'Fixture task' },
          sandbox: {
            type:
              sandbox === 'danger-full-access'
                ? 'dangerFullAccess'
                : sandbox === 'read-only' && !fs.existsSync(join(cwd, 'wrong-sandbox'))
                  ? 'readOnly'
                  : 'workspaceWrite',
          },
          model: params.model ?? 'fixture-model',
          modelProvider: 'openai',
          reasoningEffort: params.config?.model_reasoning_effort ?? null,
          approvalPolicy: params.approvalPolicy,
          ...(selectedServiceTier !== undefined ? { serviceTier: selectedServiceTier } : {}),
        });
        send({
          method: 'thread/started',
          params: { thread: { id: threadId, cwd, name: 'Fixture task' } },
        });
        break;
      case 'mcpServer/tool/call': {
        if (
          !reportTool ||
          !spec.startsWith('mcp_servers.' + params.server + '=') ||
          params.threadId !== threadId ||
          params.tool !== 'probe' ||
          fs.existsSync(join(process.env.CODEX_STATUS_FIXTURE_COORD_ROOT, 'deny-probe'))
        )
          respond(request, { isError: true });
        else respond(request, useTool('probe'));
        break;
      }
      case 'command/exec': {
        const [helper, op] = params.command;
        const root = process.env.CODEX_STATUS_FIXTURE_COORD_ROOT;
        if (
          !root ||
          !helper.startsWith(root + '/spool.sqlite.coordination/') ||
          !helper.endsWith('/coordinate') ||
          op !== 'probe'
        ) {
          respond(request, { exitCode: 1, stdout: '' });
          break;
        }
        coordinationHelper = helper;
        const probe = require('node:child_process').spawnSync(helper, ['probe'], {
          cwd: params.cwd,
          encoding: 'utf8',
          timeout: 6500,
        });
        respond(request, {
          exitCode: fs.existsSync(join(root, 'deny-probe')) ? 1 : probe.status,
          stdout: probe.stdout,
        });
        break;
      }
      case 'thread/resume':
        if (
          process.env.CODEX_STATUS_FIXTURE_REQUIRE_EXCLUDE_TURNS &&
          params.excludeTurns !== true
        ) {
          send({ id: request.id, error: { code: -32602, message: 'Resume must exclude history' } });
          break;
        }
        threadId = params.threadId ?? id;
        cwd = params.cwd ?? cwd;
        sandbox =
          process.env.CODEX_STATUS_FIXTURE_COORD_ROOT &&
          fs.existsSync(join(process.env.CODEX_STATUS_FIXTURE_COORD_ROOT, 'mismatch-sandbox'))
            ? 'danger-full-access'
            : params.sandbox;
        selectedModel = params.model ?? 'fixture-model';
        selectedServiceTier =
          params.serviceTier ??
          (fs.existsSync(join(cwd, 'inherited-fast')) ? 'priority' : undefined);
        resumed = true;
        respond(request, {
          thread: {
            id: threadId,
            cwd,
            name: 'Fixture saved session',
            status: { type: fs.existsSync(join(cwd, 'active-thread')) ? 'active' : 'idle' },
            turns: [],
            path: join(cwd || '/tmp', 'fixture-session.jsonl'),
          },
          sandbox: {
            type:
              sandbox === 'danger-full-access'
                ? 'dangerFullAccess'
                : sandbox === 'read-only'
                  ? 'readOnly'
                  : 'workspaceWrite',
          },
          model: params.model ?? 'fixture-model',
          modelProvider: 'openai',
          reasoningEffort: params.config?.model_reasoning_effort ?? null,
          approvalPolicy: params.approvalPolicy,
          ...(selectedServiceTier !== undefined ? { serviceTier: selectedServiceTier } : {}),
        });
        break;
      case 'thread/compact/start': {
        activeTurn = randomUUID();
        respond(request, {});
        send({
          method: 'turn/started',
          params: { threadId, turn: { id: activeTurn, status: 'inProgress' } },
        });
        const total = {
          inputTokens: 108,
          outputTokens: 24,
          cachedInputTokens: 52,
          reasoningOutputTokens: 6,
          totalTokens: 132,
        };
        send({
          method: 'thread/tokenUsage/updated',
          params: { threadId, turnId: activeTurn, tokenUsage: { total, last: total } },
        });
        const confirmed = !fs.existsSync(join(cwd, 'unconfirmed-compaction'));
        send({
          method: 'item/completed',
          params: {
            threadId,
            turnId: confirmed ? activeTurn : randomUUID(),
            item: { id: randomUUID(), type: 'contextCompaction' },
          },
        });
        send({
          method: 'turn/completed',
          params: { threadId, turn: { id: activeTurn, status: 'completed' } },
        });
        activeTurn = null;
        break;
      }
      case 'turn/start': {
        attempts++;
        recordTurn(request);
        const prompt = activePrompt.split('\n\n<codex_status_reporting>')[0];
        if (prompt === 'TIER_REFUSE') {
          send({ id: request.id, error: { code: -32602, message: 'fixture-private-refusal' } });
          break;
        }
        if (prompt === 'FAST_DISCONNECT') {
          process.exit(0);
        }
        if (prompt === 'FAIL_SPLIT') {
          const secret = process.env.CODEX_STATUS_FIXTURE_SECRET ?? 'fixture-private-secret-value';
          send({ id: request.id, error: { code: -32000, message: secret } });
          break;
        }
        activeTurn = randomUUID();
        respond(request, { turn: { id: activeTurn, status: 'inProgress' } });
        send({
          method: 'turn/started',
          params: { threadId, turn: { id: activeTurn, status: 'inProgress' } },
        });
        if (prompt === 'TIER_LIMIT' || prompt === 'TIER_DENY') {
          const error = {
            message: 'fixture-private-limit-detail',
            codexErrorInfo: prompt === 'TIER_DENY' ? 'unauthorized' : 'usageLimitExceeded',
          };
          send({
            method: 'error',
            params: { threadId, turnId: activeTurn, error, willRetry: false },
          });
          send({
            method: 'turn/completed',
            params: { threadId, turn: { id: activeTurn, status: 'failed', error } },
          });
          break;
        }
        if (prompt === 'REROUTE') {
          for (const turnId of [activeTurn, randomUUID()])
            send({
              method: 'model/rerouted',
              params: {
                threadId,
                turnId,
                fromModel: selectedModel,
                toModel: turnId === activeTurn ? 'fixture-alternate' : 'wrong-turn',
              },
            });
        }
        if (prompt.startsWith('WAIT_FOR_STOP_WITH_WORKER'))
          send({
            method: 'item/completed',
            params: {
              threadId,
              turnId: activeTurn,
              item: {
                id: 'spawn',
                type: 'collabAgentToolCall',
                tool: 'spawnAgent',
                receiverThreadIds: ['fixture-child'],
              },
            },
          });
        if (process.env.CODEX_STATUS_FIXTURE_COORD_ROOT) {
          const total = {
            totalTokens: 50,
            inputTokens: 40,
            cachedInputTokens: 8,
            outputTokens: 10,
            reasoningOutputTokens: 3,
          };
          for (const turnId of [randomUUID(), activeTurn, activeTurn])
            send({
              method: 'thread/tokenUsage/updated',
              params: {
                threadId,
                turnId,
                tokenUsage: { total, last: total, modelContextWindow: 10000 },
              },
            });
        }
        if ((coordinationHelper || reportTool) && process.env.CODEX_STATUS_FIXTURE_COORD_ROOT) {
          const helper = (args, input) => {
            if (reportTool) {
              if (!prompt.includes('codex_status_lead tools'))
                throw Error('Missing lead tool guidance');
              const [op, first, second, third, fourth] = args;
              const response =
                op === 'submit'
                  ? useTool('submit', {
                      to: first,
                      requestKey: fourth,
                      task: second,
                      revision: Number(third),
                      text: input,
                    })
                  : op === 'accept'
                    ? useTool('accept', { task: first, revision: Number(second) })
                    : useTool('dot_result', {
                        key: first,
                        status: second,
                        text: input,
                        ...(third ? { task: third, revision: Number(fourth) } : {}),
                      });
              if (response.isError) throw Error('Lead tool failed');
              return;
            }
            const result = require('node:child_process').spawnSync(coordinationHelper, args, {
              cwd,
              input,
              encoding: 'utf8',
            });
            if (result.status !== 0) throw Error('Dot fixture helper failed: ' + result.stderr);
          };
          if (prompt.startsWith('Dot project request ')) {
            const cmd = JSON.parse(prompt.split('\n')[0].slice('Dot project request '.length));
            if (cmd.brief.startsWith('DOT_FIXTURE_EDIT ')) {
              const recipient = cmd.brief.split(' ')[1];
              if (reportTool) {
                if (!prompt.includes('requestKey ' + cmd.key))
                  throw Error('Missing combined submission guidance');
                helper(['submit', recipient, 'DOT-EDIT', '1', cmd.key], 'FIXTURE_REPORT_DOT_EDIT');
              } else {
                helper(['submit', recipient, 'DOT-EDIT', '1'], 'FIXTURE_REPORT_DOT_EDIT');
                helper(['dot-result', cmd.key, 'delegated', 'DOT-EDIT', '1'], 'Edit delegated.');
              }
            }
          }
          if (prompt.startsWith('FIXTURE_REPORT_DOT_EDIT')) {
            if (
              sandbox !== 'workspace-write' ||
              !cwd.startsWith(process.env.CODEX_STATUS_FIXTURE_COORD_ROOT + '/')
            )
              throw Error('Wrong fixture workspace');
            fs.writeFileSync(join(cwd, 'dot-fixture.txt'), 'fixture change', { flag: 'wx' });
          }
          if (
            prompt.startsWith('Review these worker returns.') &&
            prompt.includes('"dotRequests"')
          ) {
            for (const line of prompt.split('\n').slice(1)) {
              if (!line.startsWith('{"seq":')) continue;
              const message = JSON.parse(line);
              if (
                !message.body?.liveQuestion ||
                !['AUTO-DECIDE', 'FORWARD', 'RED', 'GREEN'].includes(message.task)
              )
                continue;
              const { decision } = message.body.liveQuestion;
              const reply =
                message.task === 'AUTO-DECIDE'
                  ? useTool('resolve_question', { decision, answers: [{ option: 1 }] })
                  : useTool('escalate_question', { decision });
              if (reply.isError) throw Error('Unable to route worker question');
            }
            const message = JSON.parse(prompt.split('\n')[1]);
            if (message.task === 'DOT-EDIT') {
              helper(['accept', message.task, '1'], '');
              helper(
                ['dot-result', message.dotRequests[0], 'completed'],
                'Fixture edit checked. No hardware tests.',
              );
            }
          }
        }
        if (coordinationHelper && prompt.startsWith('FIXTURE_DISPATCH ')) {
          const recipient = prompt.split(/\s+/)[1];
          const receipt = require('node:child_process').spawnSync(
            coordinationHelper,
            ['submit', recipient, 'ONE', '1'],
            { cwd, input: 'FIXTURE_REPORT', encoding: 'utf8' },
          );
          if (receipt.status !== 0) throw Error('Fixture failed to submit');
        }
        if ((coordinationHelper || reportTool) && prompt.startsWith('FIXTURE_REPORT')) {
          const assignment = JSON.parse(/^Coordination assignment (.+)$/m.exec(prompt)[1]);
          const report = {
            status: 'ready',
            behavior: 'Fixture work',
            branch: 'none',
            worktree: cwd,
            commit: null,
            tests: 'fixture test',
            evidence: 'fixture output',
            dependencies: 'none',
            blockers: 'none',
          };
          if (prompt.startsWith('FIXTURE_REPORT_GIT_')) {
            const root = process.env.CODEX_STATUS_FIXTURE_COORD_ROOT;
            if (
              !root ||
              !cwd.startsWith(join(root, 'scratch', 'codex-')) ||
              sandbox !== 'workspace-write'
            )
              throw Error('Unexpected Git fixture target');
            const git = (...args) =>
              require('node:child_process')
                .execFileSync(
                  'git',
                  [
                    '-C',
                    cwd,
                    '-c',
                    'user.name=Fixture',
                    '-c',
                    'user.email=fixture@localhost',
                    '-c',
                    'commit.gpgsign=false',
                    '-c',
                    'core.hooksPath=/dev/null',
                    ...args,
                  ],
                  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
                )
                .trim();
            const position = assignment.task;
            if (position === 'INTEGRATE') {
              if (assignment.requires.length !== 2) throw Error('Missing integration dependencies');
              git('cherry-pick', 'refs/heads/fixture-left');
              let conflict = false;
              try {
                git('cherry-pick', 'refs/heads/fixture-right');
              } catch {
                conflict = git('diff', '--name-only', '--diff-filter=U') === 'sample.txt';
              }
              if (!conflict) throw Error('Expected a real integration conflict');
              fs.writeFileSync(join(cwd, 'sample.txt'), 'left + right');
              git('add', 'sample.txt');
              git('cherry-pick', '--continue');
              report.tests = 'Resolved sample.txt conflict and retained both edits.';
            } else if (position === 'LEFT' || position === 'RIGHT') {
              fs.writeFileSync(join(cwd, 'sample.txt'), position.toLowerCase());
              git('add', 'sample.txt');
              git('commit', '-qm', position);
              git('branch', 'fixture-' + position.toLowerCase());
            } else throw Error('Unknown Git fixture role');
            report.commit = git('rev-parse', 'HEAD');
          }
          if (reportTool && !prompt.includes('codex_status_worker report tool'))
            throw Error('Missing tool guidance');
          const receipt = reportTool
            ? { status: useTool('report', report).isError ? 1 : 0 }
            : require('node:child_process').spawnSync(
                coordinationHelper,
                ['report', assignment.task, String(assignment.revision)],
                { cwd, input: JSON.stringify(report), encoding: 'utf8' },
              );
          if (receipt.status !== 0) throw Error('Fixture failed to report');
          if (prompt.startsWith('FIXTURE_REPORT_FAIL')) {
            send({
              method: 'turn/completed',
              params: {
                threadId,
                turn: {
                  id: activeTurn,
                  status: 'failed',
                  error: { message: 'fixture failure after reporting' },
                },
              },
            });
            activeTurn = null;
            break;
          }
        }
        if (
          prompt.startsWith('ASK_NATIVE') ||
          (prompt.startsWith('Dot project request ') && prompt.includes('"brief":"ASK_LEAD"'))
        ) {
          send({
            id: 'live-decision',
            method: 'item/tool/requestUserInput',
            params: {
              threadId,
              turnId: activeTurn,
              itemId: 'live-format',
              questions: [
                {
                  id: 'format',
                  header: 'Format',
                  question: 'Which format?',
                  options: [
                    { label: 'CSV', description: 'Text' },
                    { label: 'JSON', description: 'Structured' },
                  ],
                },
                { id: 'case', header: 'Example', question: 'Which trace?', options: null },
              ],
            },
          });
          break;
        }
        if (prompt.startsWith('ASYNC_EVIDENCE')) {
          const item = {
            id: 'evidence',
            type: 'agentMessage',
            delivery: 'async',
            phase: 'commentary',
            text: evidenceChoice.title,
            questions: [evidenceChoice],
          };
          send({ method: 'item/completed', params: { threadId, turnId: activeTurn, item } });
          break;
        }
        if (prompt.startsWith('ASYNC_STACK')) {
          const item = {
            id: 'stack',
            type: 'agentMessage',
            delivery: 'async',
            phase: 'commentary',
            text: stackChoice.title,
            questions: [stackChoice],
          };
          send({ method: 'item/completed', params: { threadId, turnId: activeTurn, item } });
          break;
        }
        if (prompt.startsWith('ASYNC_CHOICE')) {
          const text = 'Time remaining: about 1 minute.\nWhich fruit?\n- Apple\n- Pear';
          const item = {
            id: 'async-fruit',
            type: 'agentMessage',
            phase: 'final_answer',
            delivery: 'async',
            text,
            questions: prompt.endsWith('_PROSE')
              ? null
              : [
                  {
                    title: 'Time remaining: about 1 minute.\nWhich fruit?',
                    options: ['Apple', 'Pear'],
                  },
                ],
          };
          send({ method: 'item/completed', params: { threadId, turnId: activeTurn, item } });
          if (!prompt.startsWith('ASYNC_CHOICE_LIVE')) {
            send({
              method: 'turn/completed',
              params: {
                threadId,
                turn: {
                  id: activeTurn,
                  status: prompt.endsWith('_FAILED') ? 'failed' : 'completed',
                },
              },
            });
            activeTurn = null;
          }
          break;
        }
        if (prompt.startsWith('NATIVE_QUESTIONS')) {
          send({
            id: 'fixture-question',
            method: 'item/tool/requestUserInput',
            params: {
              threadId,
              turnId: activeTurn,
              itemId: 'input-item',
              isBlocking: !prompt.endsWith('OPTIONAL'),
              questions: [
                {
                  id: 'platform',
                  header: 'Platform',
                  question: 'Where should I test?',
                  isOther: false,
                  options: [
                    { label: 'Mobile', description: 'Phone browser' },
                    { label: 'Desktop sk-fixture123456789', description: 'Desktop browser' },
                  ],
                },
                {
                  id: 'detail',
                  header: 'Details',
                  question: 'Which scenario?',
                  isOther: true,
                  options: [{ label: 'Login', description: 'Login flow' }],
                },
                {
                  id: 'code',
                  header: 'Code',
                  question: 'Enter the test code.',
                  isSecret: true,
                  options: null,
                },
              ],
            },
          });
          break;
        }
        if (prompt === 'COMPACT_404' || (prompt === 'TRANSIENT_ERROR' && attempts === 1)) {
          const secret = process.env.CODEX_STATUS_FIXTURE_SECRET ?? 'fixture-private-secret-value';
          const error = {
            message:
              prompt === 'COMPACT_404'
                ? `Error running remote compact task: unexpected status 404 Not Found; ${secret}`
                : `Stream disconnected before completion; ${secret}`,
          };
          send({
            method: 'error',
            params: { threadId, turnId: activeTurn, error, willRetry: false },
          });
          send({
            method: 'turn/completed',
            params: { threadId, turn: { id: activeTurn, status: 'failed', error } },
          });
          activeTurn = null;
          break;
        }
        if (prompt === 'RETRY_NOTIFICATION') {
          const secret = process.env.CODEX_STATUS_FIXTURE_SECRET ?? 'fixture-private-secret-value';
          send({
            method: 'error',
            params: {
              threadId,
              turnId: activeTurn,
              error: { message: `Reconnecting; ${secret}` },
              willRetry: true,
            },
          });
        }
        if (prompt === 'LEGACY_ERROR' || prompt === 'EMPTY_ERROR')
          send({
            method: 'error',
            params: {
              threadId,
              turnId: activeTurn,
              ...(prompt === 'LEGACY_ERROR' ? { message: 'Legacy error message' } : {}),
            },
          });
        if (prompt.startsWith('WAIT_FOR_STOP')) {
          keepAlive = setInterval(() => {}, 1000);
        } else {
          finishTimer = setTimeout(() => {
            if (!activeTurn) return;
            send({
              method: 'item/completed',
              params: {
                threadId,
                turnId: activeTurn,
                item: {
                  id: 'reply',
                  type: 'agentMessage',
                  text: prompt.startsWith('STANDALONE_RESULT')
                    ? 'Review done api_key=canary ' +
                      ' '.repeat(7970) +
                      'api_key=canary' +
                      ' more'.repeat(1599) +
                      '.🦀tail'
                    : 'Fixture response',
                  phase: 'final',
                  memoryCitation: null,
                },
              },
            });
            if (prompt.startsWith('STANDALONE_RESULT')) {
              const item = {
                id: 'other',
                type: 'agentMessage',
                phase: 'final_answer',
                text: 'canary',
              };
              send({ method: 'item/completed', params: { threadId, turnId: randomUUID(), item } });
              send({
                method: 'item/completed',
                params: { threadId: randomUUID(), turnId: activeTurn, item },
              });
              send({
                method: 'item/completed',
                params: { threadId, turnId: activeTurn, item: { ...item, phase: 'commentary' } },
              });
            }
            send({
              method: 'turn/completed',
              params: { threadId, turn: { id: activeTurn, status: 'completed', error: null } },
            });
            activeTurn = null;
          }, 300);
        }
        break;
      }
      case 'turn/steer':
        if (activePrompt.startsWith('ASYNC_EVIDENCE')) {
          if (
            !activeTurn ||
            params.threadId !== threadId ||
            params.expectedTurnId !== activeTurn ||
            params.input[0]?.text !== evidenceChoice.title + '\nCheck locally'
          ) {
            send({ id: request.id, error: { code: -32602, message: 'Wrong question or turn' } });
            break;
          }
          const late = activePrompt.startsWith('ASYNC_EVIDENCE_LATE');
          if (!late) respond(request, { turnId: activeTurn });
          send({
            method: 'turn/completed',
            params: { threadId, turn: { id: activeTurn, status: 'completed' } },
          });
          if (late) respond(request, { turnId: activeTurn });
          activeTurn = null;
          break;
        }
        if (activePrompt.startsWith('ASYNC_STACK')) {
          const choice = activePrompt.startsWith('ASYNC_STACK_TEXT')
            ? 'Keep the current base'
            : stackChoice.options[0];
          if (
            params.threadId !== threadId ||
            params.expectedTurnId !== activeTurn ||
            params.input[0]?.text !== stackChoice.title + '\n' + choice
          ) {
            send({ id: request.id, error: { code: -32602, message: 'Wrong turn or choice' } });
            break;
          }
          respond(request, { turnId: activeTurn });
          send({
            method: 'item/completed',
            params: {
              threadId,
              turnId: activeTurn,
              item: {
                id: 'confirmed',
                type: 'agentMessage',
                phase: 'final_answer',
                text: 'Continued on original turn',
              },
            },
          });
          send({
            method: 'turn/completed',
            params: { threadId, turn: { id: activeTurn, status: 'completed' } },
          });
          activeTurn = null;
          break;
        }
        if (activePrompt.startsWith('ASYNC_CHOICE_LIVE')) {
          if (
            params.threadId !== threadId ||
            params.expectedTurnId !== activeTurn ||
            !params.input[0]?.text.endsWith('Pear')
          ) {
            send({
              id: request.id,
              error: { code: -32602, message: 'Wrong question answer or turn' },
            });
            break;
          }
          respond(request, { turnId: activeTurn });
          send({
            method: 'item/completed',
            params: {
              threadId,
              turnId: activeTurn,
              item: { id: 'answer', type: 'agentMessage', text: 'Received Pear' },
            },
          });
          send({
            method: 'turn/completed',
            params: { threadId, turn: { id: activeTurn, status: 'completed' } },
          });
          activeTurn = null;
          break;
        }
        respond(request, { turnId: params.expectedTurnId ?? activeTurn });
        send({
          method: 'item/started',
          params: {
            threadId,
            turnId: activeTurn,
            item: { id: randomUUID(), type: 'userMessage', content: params.input ?? [] },
          },
        });
        break;
      case 'turn/interrupt':
        respond(request, {});
        if (activePrompt.startsWith('ASYNC_CHOICE_LIVE_STOP')) {
          // A late notification for another turn is not this interrupt's outcome.
          send({
            method: 'turn/completed',
            params: { threadId, turn: { id: randomUUID(), status: 'interrupted' } },
          });
          fs.writeFileSync(join(cwd, 'interrupt-ack'), activeTurn);
          while (activeTurn && !fs.existsSync(join(cwd, 'release-stop'))) await delay(20);
        }
        if (activePrompt.startsWith('WAIT_FOR_STOP_RELEASE'))
          while (!fs.existsSync(join(cwd, 'release-stop'))) await delay(20);
        clearTimeout(finishTimer);
        clearInterval(keepAlive);
        if (activeTurn) {
          const status = activePrompt.startsWith('ASYNC_CHOICE_LIVE_STOP')
            ? fs.readFileSync(join(cwd, 'release-stop'), 'utf8')
            : 'interrupted';
          send({
            method: 'turn/completed',
            params: { threadId, turn: { id: activeTurn, status, error: null } },
          });
          activeTurn = null;
        }
        break;
      default:
        respond(request, { data: [], nextCursor: null });
    }
  });
} else if (args[0] === '--version') {
  console.log('codex-cli fixture');
} else process.exitCode = 1;
