import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { PreviewSlots } from '../worker/preview-slots.js';

const signal = () => new AbortController().signal;
test('preview slots bound concurrency and queue size, preserve order, and remove cancelled waiters', async () => {
  const slots = new PreviewSlots(1, 2);
  const expires = Date.now() + 60000;
  try {
    const first = await slots.acquire(expires, signal());
    const cancelled = new AbortController();
    const cancelledResult = slots.acquire(expires, cancelled.signal);
    const rejection = assert.rejects(cancelledResult, /cancelled/);
    let started = false;
    const next = slots.acquire(expires, signal()).then((token) => {
      started = true;
      return token;
    });
    await assert.rejects(slots.acquire(expires, signal()), /Too many queued/);
    cancelled.abort();
    await rejection;
    assert.equal(started, false);
    const last = slots.acquire(expires, signal());
    slots.release(first);
    const second = await next;
    assert.equal(started, true);
    slots.release(first); // Duplicate cleanup must not free another request's slot.
    await assert.rejects(slots.acquire(expires, AbortSignal.abort()), /cancelled/);
    slots.release(second);
    slots.release(await last);
    slots.release(await slots.acquire(expires, signal()));
  } finally {
    slots.closeAll();
  }
});

test('preview slots expire, time out bounded waits and discard work when the PC disconnects', async () => {
  const slots = new PreviewSlots(1, 2, 30);
  const expires = Date.now() + 60000;
  try {
    await slots.acquire(expires, signal());
    await assert.rejects(slots.acquire(expires, signal()), /busy loading previews/);
    const queued = assert.rejects(slots.acquire(expires, signal()), /disconnected/);
    slots.closeAll();
    await queued;
    await assert.rejects(slots.acquire(Date.now() - 1, signal()), /expired/);
    await slots.acquire(Date.now() + 10, signal());
    await delay(20);
    slots.release(await slots.acquire(expires, signal()));
  } finally {
    slots.closeAll();
  }
});
