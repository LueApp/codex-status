import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  mkdirSync,
  copyFileSync,
  chmodSync,
  renameSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { SignJWT } from 'jose';
import { setTimeout as delay } from 'node:timers/promises';
import { buildApp, type AppConfig } from '../src/server/app.js';
import { Spool } from '../src/collector/spool.js';
import { serviceOrigin } from '../src/shared/connection.js';
import { execFileSync } from 'node:child_process';
import { parseEnv } from 'node:util';

const origin = 'https://codex-status.lue-app.com';
const base: AppConfig = {
  mode: 'local',
  dbPath: ':memory:',
  viewerPassword: 'p'.repeat(32),
  sessionSecret: 's'.repeat(32),
  collectors: { local: 'c'.repeat(32) },
};
test('pairing requires the approved origin, expires, is one-use, and creates an origin-bound memory session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-pair-')),
    pairingPath = join(dir, 'pair.json');
  const secret = randomBytes(32).toString('hex'),
    hash = createHash('sha256').update(secret).digest('hex');
  writeFileSync(pairingPath, JSON.stringify({ origin, hash, expiresAt: Date.now() + 60000 }));
  const { app } = await buildApp({ ...base, pairingPath });
  const headers = { origin, 'x-codex-status': '1' };
  try {
    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/pair',
      headers: {
        origin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,x-codex-status',
      },
    });
    assert.equal(preflight.statusCode, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], origin);
    assert.equal(preflight.headers['access-control-allow-private-network'], 'true');
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/pair',
          headers: { origin: 'https://evil.invalid', 'x-codex-status': '1' },
          payload: { secret },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/pair',
          headers,
          payload: { secret: '0'.repeat(64) },
        })
      ).statusCode,
      401,
    );
    const paired = await app.inject({
      method: 'POST',
      url: '/api/pair',
      headers,
      payload: { secret },
    });
    assert.equal(paired.statusCode, 200);
    assert.ok(!existsSync(pairingPath));
    const session = paired.json().session;
    assert.equal(
      (
        await app.inject({
          url: '/api/snapshot',
          headers: { origin, authorization: `Bearer ${session}` },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (await app.inject({ url: '/api/snapshot', headers: { authorization: `Bearer ${session}` } }))
        .statusCode,
      401,
    );
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/pair', headers, payload: { secret } }))
        .statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/login',
          headers: { origin },
          payload: { password: base.viewerPassword },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (await app.inject({ url: '/api/health', headers: { host: 'evil.invalid' } })).statusCode,
      403,
    );
    writeFileSync(pairingPath, JSON.stringify({ origin, hash, expiresAt: Date.now() - 1 }));
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/pair', headers, payload: { secret } }))
        .statusCode,
      401,
    );
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test('remote exec needs operator access, forwards bypass, keeps prompts off argv/records, and deduplicates launches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-control-'));
  const project = join(dir, 'project folder');
  mkdirSync(project);
  mkdirSync(join(dir, 'bin'));
  copyFileSync('tests/fixtures/fake-codex.cjs', join(dir, 'bin', 'codex'));
  chmodSync(join(dir, 'bin', 'codex'), 0o700);
  const previous = {
    PATH: process.env.PATH,
    CODEX_STATUS_FIXTURE_CWD: process.env.CODEX_STATUS_FIXTURE_CWD,
    CODEX_STATUS_FIXTURE_RECORD: process.env.CODEX_STATUS_FIXTURE_RECORD,
    CODEX_STATUS_FIXTURE_SECRET: process.env.CODEX_STATUS_FIXTURE_SECRET,
  };
  process.env.PATH = join(dir, 'bin') + ':' + process.env.PATH;
  process.env.CODEX_STATUS_FIXTURE_CWD = dir;
  process.env.CODEX_STATUS_FIXTURE_RECORD = join(dir, 'calls');
  process.env.CODEX_STATUS_FIXTURE_SECRET = 'fixture-private-secret-value';
  const config: AppConfig = {
    ...base,
    dbPath: join(dir, 'server.sqlite'),
    allowedOrigins: [origin],
    execution: {
      enabled: true,
      collectorId: 'local',
      collectorToken: base.collectors.local,
      spoolPath: join(dir, 'spool.sqlite'),
      machine: 'fixture',
      backendUrl: 'http://127.0.0.1:4310',
    },
  };
  const { app, store } = await buildApp(config);
  try {
    const viewer = await new SignJWT({ role: 'viewer' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('codex-status')
      .setAudience('viewer')
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(base.sessionSecret));
    const body = {
      id: randomUUID(),
      mode: 'new',
      cwd: project,
      prompt: 'A private fixture prompt',
      skipGitRepoCheck: true,
      bypass: true,
      model: 'fixture-model',
      reasoningEffort: 'high',
      serviceTier: 'fast',
    };
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/executions',
          headers: { authorization: `Bearer ${viewer}` },
          payload: body,
        })
      ).statusCode,
      403,
    );
    const login = await app.inject({
      method: 'POST',
      url: '/api/login',
      headers: { origin, 'x-codex-status': '1' },
      payload: { password: base.viewerPassword },
    });
    const headers = {
      origin,
      'x-codex-status': '1',
      authorization: `Bearer ${login.json().session}`,
    };
    const options = await app.inject({
      method: 'POST',
      url: '/api/execution-options',
      headers,
      payload: { cwd: dir },
    });
    assert.equal(options.statusCode, 200);
    assert.equal(
      (await app.inject({ url: '/api/auth', headers })).json().canBrowseDirectories,
      true,
    );
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/directories', payload: { path: dir } }))
        .statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/directories',
          headers: { authorization: `Bearer ${viewer}` },
          payload: { path: dir },
        })
      ).statusCode,
      403,
    );
    const folders = await app.inject({
      method: 'POST',
      url: '/api/directories',
      headers,
      payload: { path: dir },
    });
    assert.equal(folders.statusCode, 200);
    assert.ok(folders.json().folders.some((f: { path: string }) => f.path === project));
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/session-location',
          headers,
          payload: { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        })
      ).json().path,
      dir,
    );
    for (const cwd of ['relative-folder', join(dir, 'missing')]) {
      const invalid = await app.inject({
        method: 'POST',
        url: '/api/executions',
        headers,
        payload: { ...body, id: randomUUID(), cwd },
      });
      assert.equal(invalid.statusCode, 400);
    }
    assert.equal(
      (await app.inject({ url: '/api/executions', headers })).json().executions.length,
      0,
    );
    assert.equal((await app.inject({ url: '/api/auth', headers })).json().canConfigureModels, true);
    assert.equal(options.json().configured.model, 'fixture-custom');
    assert.equal(options.json().configured.serviceTier, 'fast');
    assert.ok(!options.body.includes('must-not-leak'));
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/execution-options',
          headers: { authorization: `Bearer ${viewer}` },
          payload: {},
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/executions',
          headers,
          payload: { ...body, id: randomUUID(), reasoningEffort: 'low' },
        })
      ).statusCode,
      400,
    );
    const [first, retry] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/executions',
        headers,
        payload: body,
      }),
      app.inject({ method: 'POST', url: '/api/executions', headers, payload: body }),
    ]);
    assert.equal(first.statusCode, 200);
    assert.equal(retry.json().id, first.json().id);
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/executions', headers, payload: body })).json()
        .id,
      body.id,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/executions',
          headers,
          payload: { ...body, prompt: 'different' },
        })
      ).statusCode,
      409,
    );
    let execution: any;
    for (let i = 0; i < 100; i++) {
      execution = (await app.inject({ url: '/api/executions', headers })).json().executions[0];
      if (execution.status === 'ended' || execution.status === 'failed') break;
      await delay(100);
    }
    assert.equal(execution.status, 'ended');
    assert.ok(execution.taskId);
    assert.equal(execution.sessionId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    const settingsUrl = `/api/executions?sessionId=${execution.sessionId}`;
    assert.deepEqual((await app.inject({ url: settingsUrl, headers })).json().replySettings, {
      bypass: true,
      skipGitRepoCheck: true,
      sandbox: 'workspace-write',
      serviceTier: 'fast',
    });
    assert.equal((await app.inject({ url: settingsUrl })).statusCode, 401);
    assert.equal(
      (await app.inject({ url: settingsUrl, headers: { authorization: `Bearer ${viewer}` } }))
        .statusCode,
      403,
    );
    const calls = readFileSync(join(dir, 'calls'), 'utf8')
      .trim()
      .split('\n')
      .map((v) => JSON.parse(v));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].serviceTier, 'fast');
    assert.equal(calls[0].cwd, project);
    assert.equal(calls[0].args[calls[0].args.indexOf('-C') + 1], project);
    renameSync(project, join(dir, 'moved-project'));
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/executions', headers, payload: body })).json()
        .id,
      body.id,
      'an acknowledged retry does not revalidate a folder that later moved',
    );
    renameSync(join(dir, 'moved-project'), project);
    assert.ok(calls[0].args.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert.equal(calls[0].args[calls[0].args.indexOf('--model') + 1], 'fixture-model');
    assert.ok(calls[0].args.includes('model_reasoning_effort="high"'));
    assert.equal(
      calls[0].progressRequested,
      true,
      'browser execution must include the reporting instructions',
    );
    assert.ok(!JSON.stringify(calls).includes(body.prompt));
    assert.ok(!JSON.stringify(execution).includes(body.prompt));
    assert.equal(
      store.db.prepare('SELECT id FROM execution_retry_drafts WHERE id=?').get(body.id),
      undefined,
    );
    // Fail in the collector's session lookup, before it can register a monitor task.
    const early = {
      id: randomUUID(),
      mode: 'resume',
      sessionId: randomUUID(),
      cwd: project,
      title: 'Different from the typed prompt',
      prompt: '  Preserve this line.\nAnd the next one.  ',
    };
    process.env.CODEX_STATUS_FIXTURE_CWD = '';
    const accepted = await app.inject({
      method: 'POST',
      url: '/api/executions',
      headers,
      payload: early,
    });
    process.env.CODEX_STATUS_FIXTURE_CWD = dir;
    assert.equal(accepted.statusCode, 200);
    assert.equal(accepted.json().taskId, null);
    assert.equal(
      store.db
        .prepare(
          "SELECT json_extract(json,'$.prompt') AS prompt FROM execution_retry_drafts WHERE id=?",
        )
        .get(early.id)?.prompt,
      early.prompt,
    );
    for (let i = 0; i < 100; i++) {
      execution = (await app.inject({ url: '/api/executions', headers })).json().executions[0];
      if (execution.status === 'failed') break;
      await delay(100);
    }
    assert.equal(execution.status, 'failed');
    assert.equal(execution.turnStarted, false);
    assert.equal(store.task(execution.taskId)?.status, 'failed');
    const recovered = await app.inject({
      url: `/api/executions?retryTaskId=${execution.taskId}`,
      headers,
    });
    assert.equal(recovered.json().retryDraft.prompt, early.prompt);
    assert.equal(recovered.json().executions[0].sessionId, early.sessionId);
    const failure = { ...body, id: randomUUID(), prompt: 'FAIL_SPLIT' };
    await app.inject({ method: 'POST', url: '/api/executions', headers, payload: failure });
    for (let i = 0; i < 100; i++) {
      execution = (await app.inject({ url: '/api/executions', headers })).json().executions[0];
      if (execution.status === 'failed') break;
      await delay(100);
    }
    assert.equal(execution.status, 'failed');
    assert.ok(!execution.error.includes(process.env.CODEX_STATUS_FIXTURE_SECRET!));
    assert.match(execution.error, /REDACTED/);
    const outsideGit = {
      ...body,
      id: randomUUID(),
      mode: 'resume',
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      prompt: 'REQUIRE_GIT_CHECK\n' + process.env.CODEX_STATUS_FIXTURE_SECRET,
      bypass: false,
      skipGitRepoCheck: false,
      serviceTier: 'default',
    };
    await app.inject({ method: 'POST', url: '/api/executions', headers, payload: outsideGit });
    for (let i = 0; i < 100; i++) {
      execution = (await app.inject({ url: '/api/executions', headers }))
        .json()
        .executions.find((r: any) => r.id === outsideGit.id);
      if (execution.status === 'failed') break;
      await delay(100);
    }
    assert.equal(execution.status, 'failed');
    assert.ok(execution.taskId);
    assert.equal(
      execution.turnStarted,
      false,
      'a monitor task ID must not mean a Codex turn started',
    );
    assert.match(execution.error, /--skip-git-repo-check/);
    const spool = new Spool(config.execution!.spoolPath);
    try {
      for (let batch = spool.batch(); batch.length; batch = spool.batch()) {
        store.ingest('local', batch);
        spool.ack(batch.map((event) => event.id));
      }
    } finally {
      spool.close();
    }
    const retryUrl = `/api/executions?retryTaskId=${execution.taskId}`;
    assert.equal((await app.inject({ url: retryUrl })).statusCode, 401);
    assert.equal(
      (await app.inject({ url: retryUrl, headers: { authorization: `Bearer ${viewer}` } }))
        .statusCode,
      403,
    );
    const details = await app.inject({ url: retryUrl, headers });
    assert.equal(details.statusCode, 200, details.body);
    assert.equal(details.json().executions[0].id, outsideGit.id);
    assert.equal(
      details.json().context.request,
      '',
      'a startup failure must not borrow the previous launch prompt',
    );
    assert.deepEqual(details.json().retryDraft, {
      prompt: 'REQUIRE_GIT_CHECK\n[REDACTED]',
      promptChanged: true,
      uploads: [],
      reattachFiles: false,
    });
    assert.ok(
      !(await app.inject({ url: '/api/executions', headers })).body.includes('REQUIRE_GIT_CHECK'),
    );
    const trustedRetry = { ...outsideGit, id: randomUUID(), skipGitRepoCheck: true };
    await app.inject({ method: 'POST', url: '/api/executions', headers, payload: trustedRetry });
    for (let i = 0; i < 100; i++) {
      execution = (await app.inject({ url: '/api/executions', headers }))
        .json()
        .executions.find((r: any) => r.id === trustedRetry.id);
      if (execution.status === 'ended') break;
      await delay(100);
    }
    assert.equal(execution.status, 'ended');
    assert.equal(execution.turnStarted, true);
    const gitCall = JSON.parse(readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').at(-1)!);
    assert.equal(gitCall.serviceTier, null, 'Off clears the tier on a resumed session');
    assert.ok(!gitCall.args.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert.deepEqual((await app.inject({ url: settingsUrl, headers })).json().replySettings, {
      bypass: false,
      skipGitRepoCheck: true,
      sandbox: 'workspace-write',
      serviceTier: 'default',
    });
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/executions',
          headers: {
            origin: 'https://evil.invalid',
            'x-codex-status': '1',
            authorization: headers.authorization,
          },
          payload: { ...body, id: randomUUID() },
        })
      ).statusCode,
      403,
    );
  } finally {
    await app.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
test('installer configuration is private, preserves credentials, and stores only the pairing hash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-install-config-')),
    secret = randomBytes(32).toString('hex'),
    hash = createHash('sha256').update(secret).digest('hex');
  try {
    const env = { ...process.env, CODEX_STATUS_INSTALL_ROOT: dir };
    execFileSync(process.execPath, ['scripts/configure-machine.mjs', origin, '4321', hash], {
      env,
    });
    const first = parseEnv(readFileSync(join(dir, 'config', 'service.env'), 'utf8'));
    execFileSync(process.execPath, ['scripts/configure-machine.mjs', origin, '4321', hash], {
      env,
    });
    const second = parseEnv(readFileSync(join(dir, 'config', 'service.env'), 'utf8'));
    assert.equal(first.VIEWER_PASSWORD, second.VIEWER_PASSWORD);
    assert.equal(first.COLLECTOR_TOKENS, second.COLLECTOR_TOKENS);
    assert.equal(second.EXECUTION_ENABLED, '1');
    const pair = readFileSync(join(dir, 'data', 'pairing.json'), 'utf8');
    assert.ok(pair.includes(hash));
    assert.ok(!pair.includes(secret));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('service addresses cannot contain credentials and remote plaintext connections are rejected', () => {
  assert.equal(serviceOrigin('http://127.0.0.1:4310/'), 'http://127.0.0.1:4310');
  assert.equal(serviceOrigin('https://machine.example.com'), 'https://machine.example.com');
  for (const address of [
    'http://machine.example.com',
    'https://user:password@machine.example.com',
    'https://machine.example.com/?token=secret',
    'https://machine.example.com/api',
  ])
    assert.throws(() => serviceOrigin(address));
});
