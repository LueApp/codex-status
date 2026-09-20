#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const { createHash } = require('node:crypto');
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const args = process.argv.slice(2);
if (args[0] === 'app-server') {
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const request = JSON.parse(line);
    if (request.id === undefined) return;
    const result =
      request.method === 'initialize'
        ? {}
        : request.method === 'model/list'
          ? {
              data: [
                {
                  model: 'fixture-model',
                  displayName: 'Fixture model',
                  defaultReasoningEffort: 'medium',
                  supportedReasoningEfforts: [
                    { reasoningEffort: 'medium' },
                    { reasoningEffort: 'high' },
                  ],
                },
              ],
              nextCursor: null,
            }
          : request.method === 'config/read'
            ? {
                config: {
                  model: 'fixture-custom',
                  model_reasoning_effort: 'high',
                  api_key: 'must-not-leak',
                },
              }
            : request.method === 'thread/read'
              ? {
                  thread: {
                    id: request.params.threadId,
                    cwd: process.env.CODEX_STATUS_FIXTURE_CWD,
                    name: 'Fixture saved session',
                    turns: [],
                  },
                }
              : { data: [], nextCursor: null };
    process.stdout.write(JSON.stringify({ id: request.id, result }) + '\n');
  });
} else if (args[0] === 'exec') {
  let prompt = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (data) => (prompt += data));
  process.stdin.on('end', () => {
    if (prompt.startsWith('REQUIRE_GIT_CHECK') && !args.includes('--skip-git-repo-check')) {
      process.stderr.write(
        'Not inside a trusted directory and --skip-git-repo-check was not specified.\n',
      );
      process.exitCode = 1;
      return;
    }
    if (prompt.split('\n\n<codex_status_reporting>')[0] === 'FAIL_SPLIT') {
      const secret = process.env.CODEX_STATUS_FIXTURE_SECRET;
      process.stderr.write(secret.slice(0, 8));
      setTimeout(() => {
        process.stderr.write(secret.slice(8));
        process.exitCode = 1;
      }, 30);
      return;
    }
    if (process.env.CODEX_STATUS_FIXTURE_RECORD)
      fs.appendFileSync(
        process.env.CODEX_STATUS_FIXTURE_RECORD,
        JSON.stringify({
          args,
          cwd: process.cwd(),
          promptHash: createHash('sha256').update(prompt).digest('hex'),
          progressRequested: prompt.endsWith('</codex_status_reporting>'),
          planRunId: /<codex_status_plan run="([a-f0-9-]+)">/.exec(prompt)?.[1],
        }) + '\n',
      );
    const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
    send({ type: 'thread.started', thread_id: id });
    send({ type: 'turn.started' });
    if (prompt.startsWith('WAIT_FOR_STOP')) {
      if (prompt.startsWith('WAIT_FOR_STOP_IGNORE_TERM')) process.on('SIGTERM', () => {});
      setInterval(() => {}, 1000);
      return;
    }
    setTimeout(() => {
      send({
        type: 'item.completed',
        item: { id: 'reply', type: 'agent_message', text: 'Fixture response' },
      });
      send({ type: 'turn.completed' });
    }, 300);
  });
} else if (args[0] === '--version') console.log('codex-cli fixture');
else process.exitCode = 1;
