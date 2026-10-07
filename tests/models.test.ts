import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  SessionSettingsReader,
  MAX_SETTINGS_BYTES,
  parseTurnSettings,
} from '../src/collector/session-settings.js';
import { requestedModelSettings } from '../src/collector/model-flags.js';
import { execArguments } from '../src/collector/exec-runner.js';
import { executionSchema } from '../src/shared/execution.js';
import { reduceTask, type TaskEvent } from '../src/shared/events.js';

test('Fast mode validates overrides and leaves old requests at Codex defaults', () => {
  const base = { id: randomUUID(), mode: 'new', cwd: '/tmp', prompt: 'test' };
  assert.equal(executionSchema.parse(base).serviceTier, undefined);
  for (const serviceTier of ['fast', 'default'])
    assert.equal(executionSchema.parse({ ...base, serviceTier }).serviceTier, serviceTier);
  for (const serviceTier of ['priority', 'invalid', true, null])
    assert.equal(executionSchema.safeParse({ ...base, serviceTier }).success, false);
  for (const flags of [
    ['-c', 'service_tier="fast"'],
    ['--config=service_tier="fast"'],
    ["-cservice_tier='priority'"],
  ])
    assert.equal(requestedModelSettings(flags).requestedServiceTier, 'fast');
  assert.equal(
    requestedModelSettings(['-c', 'service_tier="default"']).requestedServiceTier,
    'default',
  );
  assert.equal(requestedModelSettings([]).requestedServiceTier, undefined);
  assert.throws(() => requestedModelSettings(['-c', 'service_tier="invalid"']));
  assert.equal(
    requestedModelSettings(['-c', 'service_tier="fast"', '-c', 'service_tier="default"'])
      .requestedServiceTier,
    'default',
  );
});

test('model overrides occupy the exec resume options and retain reasoning config/bypass', () => {
  for (const flags of [['-m', 'model-one'], ['--model=model-one'], ['-mmodel-one']]) {
    const args = execArguments(
      '/tmp/project',
      [
        ...flags,
        '-c',
        'model_reasoning_effort="high"',
        '--dangerously-bypass-approvals-and-sandbox',
      ],
      randomUUID(),
    );
    assert.ok(args.indexOf('--model') > args.indexOf('resume'));
    assert.equal(args[args.indexOf('--model') + 1], 'model-one');
    assert.ok(args.includes('model_reasoning_effort="high"'));
    assert.ok(args.includes('--dangerously-bypass-approvals-and-sandbox'));
  }
  assert.deepEqual(
    requestedModelSettings([
      '-c',
      'model="config-model"',
      '--model',
      'chosen-model',
      '-c',
      "model_reasoning_effort='low'",
    ]),
    { requestedModel: 'chosen-model', requestedReasoningEffort: 'low', observed: null },
  );
  assert.deepEqual(requestedModelSettings([]), {
    requestedModel: null,
    requestedReasoningEffort: null,
    observed: null,
  });
  for (const model of ['--dangerously-bypass-approvals-and-sandbox', 'bad\nmodel', 'bad"model'])
    assert.equal(
      executionSchema.safeParse({
        id: randomUUID(),
        mode: 'new',
        cwd: '/tmp',
        prompt: 'test',
        model,
      }).success,
      false,
    );
});

test('session metadata fallback is version-gated, bounded, selective and rejects stale prior turns', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-model-metadata-')),
    path = join(dir, 'session.jsonl');
  const reader = new SessionSettingsReader();
  const context = (at: string, model: string, effort: string) =>
    JSON.stringify({
      type: 'turn_context',
      timestamp: at,
      payload: { model, effort, user_instructions: 'private-prompt', secret: 'never-upload' },
    }) + '\n';
  try {
    writeFileSync(
      path,
      context('2026-01-01T00:00:00Z', 'old', 'high') +
        context('2026-01-02T00:00:00Z', 'new', 'low'),
    );
    const thread = { path, cliVersion: '0.128.0' };
    const settings = reader.read(thread)!;
    assert.equal(settings.model, 'new');
    assert.equal(settings.reasoningEffort, 'low');
    assert.ok(!JSON.stringify(settings).includes('private-prompt'));
    assert.equal(reader.read({ ...thread, cliVersion: '0.129.0' }), null);
    assert.equal(reader.read(thread, Date.parse('2026-01-03T00:00:00Z')), null);
    writeFileSync(path, context('2026-01-03T00:00:00Z', 'changed', 'medium'));
    assert.equal(
      reader.read(thread)!.model,
      'changed',
      'metadata cache invalidates on file changes',
    );
    writeFileSync(
      path,
      context('2026-01-03T00:00:00Z', 'outside-tail', 'medium') +
        'x'.repeat(MAX_SETTINGS_BYTES + 100),
    );
    assert.equal(reader.read(thread), null, 'context outside the bounded tail is unknown');
    assert.equal(
      parseTurnSettings('broken\n' + context('2026-01-04T00:00:00Z', 'fresh', 'low'))!.model,
      'fresh',
    );
    assert.equal(parseTurnSettings('{"type":"agent_message","model":"guess"}\n'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('requested and recorded settings persist separately and a follow-up clears old observations', () => {
  let seq = 0;
  const taskId = randomUUID();
  const event = (data: TaskEvent['data']): TaskEvent => ({
    version: 1,
    id: randomUUID(),
    taskId,
    seq: ++seq,
    at: new Date().toISOString(),
    data,
  });
  let task = reduceTask(
    null,
    event({
      kind: 'created',
      title: 'Test',
      objective: 'Test',
      project: 'test',
      machine: 'machine',
      demo: false,
    }),
    'local',
  );
  task = reduceTask(
    task,
    event({
      kind: 'settings',
      settings: {
        requestedModel: 'requested',
        requestedReasoningEffort: 'high',
        observed: {
          model: 'recorded',
          reasoningEffort: 'medium',
          source: 'session-metadata',
          at: '2026-01-01T00:00:00Z',
        },
      },
    }),
    'local',
  );
  assert.equal(task.modelSettings!.requestedModel, 'requested');
  assert.equal(task.modelSettings!.observed!.model, 'recorded');
  task = reduceTask(
    task,
    event({
      kind: 'settings',
      settings: { requestedModel: 'next', requestedReasoningEffort: 'low', observed: null },
    }),
    'local',
  );
  assert.equal(task.modelSettings!.observed, null);
  assert.equal(task.modelSettings!.requestedModel, 'next');
});
