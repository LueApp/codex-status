import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { SessionCatalog } from '../src/collector/catalog.js';
import { CATALOG_RESPONSE_LIMIT, codexEnvironment } from '../src/collector/app-server.js';
import { boundedLines } from '../src/collector/adapter.js';
import { historyPageSchema } from '../src/shared/sessions.js';

test('catalog reads responses above 16 MiB and still returns bounded, redacted history pages', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-catalog-response-'));
  writeFileSync(
    join(dir, 'codex'),
    `#!/usr/bin/env node
const { createInterface } = require('node:readline');
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  if (request.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: request.id, result: {} }) + '\\n');
    return;
  }
  if (request.method !== 'thread/read' || !request.params.includeTurns) process.exit(1);
  const items = Array.from({ length: 90 }, (_, i) => ({
    id: 'item-' + i, type: 'agentMessage', text: 'secret message-' + i,
  }));
  items.push({ id: 'command', type: 'commandExecution', command: 'echo secret',
    aggregatedOutput: '界'.repeat(6 * 1024 * 1024) });
  process.stdout.write(JSON.stringify({ id: request.id, result: {
    thread: { turns: [{ id: 'turn', items, status: 'completed' }] },
  } }) + '\\n');
});
`,
    { mode: 0o755 },
  );
  const catalog = new SessionCatalog('test', (s) => s.replaceAll('secret', '[redacted]'), {
    ...codexEnvironment(),
    PATH: dir + delimiter + process.env.PATH,
  });
  try {
    const first = historyPageSchema.parse(
      await catalog.history('session', { turn: 0, item: 0 }, false, 4000),
    );
    assert.equal(first.entries.length, 40);
    assert.equal(first.entries[0].text, 'echo [redacted]');
    assert.equal(first.entries[0].output, '');
    assert.equal(first.entries[0].truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(first)) < 700 * 1024);
    const second = await catalog.history('session', first.nextCursor!, true, 4000);
    assert.equal(second.entries[0].text, '[redacted] message-50');
    const third = await catalog.history('session', second.nextCursor!, false, 4000);
    assert.equal(third.entries.length, 11);
    assert.equal(third.nextCursor, null);
    const captured = await catalog.history('session', { turn: 0, item: 0 }, true, 4000);
    assert.equal(captured.entries[0].output, '界'.repeat(4000));
    assert.equal(captured.entries[0].truncated, true);
  } finally {
    catalog.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('catalog transport still rejects responses above its finite limit and recovers framing', async () => {
  async function* chunks() {
    const chunk = Buffer.alloc(1024 * 1024, 120);
    for (let i = 0; i < CATALOG_RESPONSE_LIMIT / chunk.length; i++) yield chunk;
    yield Buffer.from('x\n{"id":2}\n');
  }
  const lines = [];
  for await (const line of boundedLines(chunks(), CATALOG_RESPONSE_LIMIT)) lines.push(line);
  assert.deepEqual(lines, [null, '{"id":2}']);
});
