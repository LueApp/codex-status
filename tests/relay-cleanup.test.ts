import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { githubFixture, localRelay, login, post, read } from './remote-harness.js';

test('sign-in and pairing tolerate a cleanup backlog; each scheduled run drains one bounded batch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-relay-cleanup-'));
  const github = githubFixture();
  const { mf, db, origin } = await localRelay(dir, github);
  try {
    const cutoff = Date.now() - 60000;
    const seed = (rows: number) =>
      `WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<${rows})`;
    await db.batch([
      db.prepare(seed(55633) + " INSERT INTO rate_limits SELECT 'old-'||n,1,0 FROM nums"),
      db.prepare("INSERT INTO rate_limits VALUES ('active',7,?)").bind(cutoff + 86400000),
      db.prepare(seed(1000) + " INSERT INTO oauth_states SELECT n,'v',0 FROM nums"),
      db.prepare(
        seed(1000) + " INSERT INTO pairings SELECT n,n,'p',n,'PC','a',NULL,'pending',0,0 FROM nums",
      ),
      db.prepare("INSERT INTO users VALUES ('old-owner','retired',0)"),
      db.prepare("INSERT INTO devices VALUES ('d','old-owner','PC','a','p',0,1)"),
      db.prepare("INSERT INTO sessions VALUES ('s','old-owner',0)"),
      db.prepare(
        seed(26) +
          " INSERT INTO previews SELECT n,'d','s','old-owner','o','/',NULL,0,NULL,0 FROM nums",
      ),
    ]);
    const cookie = await login(origin, github, { id: 101, login: 'alice' });
    const pair = await post(origin, '/remote/enrollment/start', {
      deviceId: 'a'.repeat(32),
      agentHash: 'b'.repeat(64),
      pollHash: 'c'.repeat(64),
      name: 'New PC',
    });
    assert.equal(pair.status, 200);
    const expiredCounters = () =>
      db.prepare('SELECT COUNT(*) AS n FROM rate_limits WHERE expires_at=0').first<number>('n');
    assert.equal(await expiredCounters(), 55633);

    const worker = await mf.getWorker();
    const tick = async (time: number) => {
      assert.equal((await worker.scheduled({ scheduledTime: new Date(time) })).outcome, 'ok');
      const report = await db
        .prepare('SELECT rows_written FROM cleanup_runs WHERE scheduled_at=?')
        .bind(time)
        .first<string>('rows_written');
      assert.ok(report);
      return JSON.parse(report);
    };
    const first = await tick(cutoff);
    assert.equal(await expiredCounters(), 55533);
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM previews').first('n'), 1);
    assert.equal(first.sessions, 0);
    assert.equal(first.devices, 0);
    assert.ok(first.previews >= 25 && first.oauth_states >= 25 && first.pairings >= 25);
    assert.ok(first.rate_limits >= 100);
    assert.deepEqual(await tick(cutoff), first);
    assert.equal(await expiredCounters(), 55533);
    const second = await tick(cutoff + 1000);
    assert.equal(await expiredCounters(), 55433);
    assert.ok(second.sessions >= 1 && second.devices >= 1);
    assert.equal(
      await db.prepare("SELECT count FROM rate_limits WHERE key='active'").first('count'),
      7,
    );
    assert.equal(
      (await (await read(origin, '/remote/account', cookie)).json()).user.login,
      'alice',
    );
  } finally {
    await mf.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
