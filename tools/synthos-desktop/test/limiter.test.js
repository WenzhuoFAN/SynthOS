'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { createLimiter } = require('../src/engine');

test('limiter caps concurrent tasks and releases capacity after failure', async () => {
  const limiter = createLimiter({ maxConcurrent: 2, perMinute: 20 });
  let running = 0;
  let peak = 0;
  const tasks = Array.from({ length: 5 }, (_, index) => limiter.run(async () => {
    running++;
    peak = Math.max(peak, running);
    try {
      await delay(10);
      if (index === 2) throw new Error('failed task');
      return index;
    } finally {
      running--;
    }
  }));
  const results = await Promise.allSettled(tasks);
  assert.equal(peak, 2);
  assert.equal(running, 0);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 4);
});

test('limiter enforces a rolling per-minute request cap', async () => {
  const windowMs = 50;
  const limiter = createLimiter({ maxConcurrent: 5, perMinute: 2, windowMs });
  const starts = [];
  await Promise.all(Array.from({ length: 5 }, () => limiter.run(() => starts.push(performance.now()))));
  for (let i = 2; i < starts.length; i++) assert.ok(starts[i] - starts[i - 2] >= windowMs - 1);
});

test('limiter removes aborted queued tasks before executing them', async () => {
  const limiter = createLimiter({ maxConcurrent: 1 });
  const first = limiter.run(() => delay(15));
  const controller = new AbortController();
  let called = false;
  const queued = limiter.run(() => { called = true; }, { signal: controller.signal });
  controller.abort();
  await assert.rejects(queued, { name: 'AbortError' });
  await first;
  assert.equal(called, false);
  assert.equal(await limiter.run(() => 'next'), 'next');
});
