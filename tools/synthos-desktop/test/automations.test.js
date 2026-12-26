'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAutomations, nextTime } = require('../src/main/automations');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synthos-schedule-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = new Date(2026, 11, 28, 9, 0, 0).getTime();
  const file = path.join(dir, 'jobs.json');
  const calls = [];
  const run = async job => {
    calls.push(job);
    return { threadId: 'thread-' + calls.length, status: 'completed', summary: '任务完成' };
  };
  const open = (runner = run) => createAutomations({ file, now: () => now, run: runner });
  const task = { name: 'Daily sync', project: dir, prompt: 'summarize', frequency: 'daily', at: now + 60000 };
  return { open, task, calls, advance: ms => { now += ms; } };
}

test('calendar schedules advance beyond sleep without replaying a backlog', () => {
  const first = new Date(2026, 11, 31, 23, 15).getTime();
  const now = new Date(2027, 0, 2, 23, 15).getTime();
  assert.equal(nextTime('daily', first, now), new Date(2027, 0, 3, 23, 15).getTime());
  assert.equal(nextTime('weekly', first, now), new Date(2027, 0, 7, 23, 15).getTime());
  assert.equal(nextTime('hourly', first, now), now + 3600000);
  assert.equal(nextTime('once', first, now), null);
});

test('scheduler persists deadlines and review results, supports pause, immediate run, dismiss and delete', async t => {
  const { open, task, calls, advance } = setup(t);
  const jobs = open();
  const job = jobs.create(task);
  await jobs.tick();
  assert.equal(calls.length, 0);
  advance(60000);
  await jobs.tick();
  await jobs.tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].project, task.project);
  assert.equal(calls[0].prompt, task.prompt);
  jobs.pause(job.id, true);
  advance(24 * 3600000);
  const reopened = open();
  await reopened.tick();
  assert.equal(calls.length, 1);
  await reopened.runNow(job.id);
  assert.equal(calls.length, 2);
  const queue = reopened.state().queue;
  assert.equal(queue.length, 2);
  assert.equal(queue[0].threadId, 'thread-2');
  reopened.dismiss(queue[0].id);
  reopened.remove(job.id);
  assert.deepEqual(open().state().jobs, []);
  assert.equal(open().state().queue.length, 1);
  assert.throws(() => reopened.create({ ...task, prompt: '' }), /提示/);
  assert.throws(() => reopened.create({ ...task, frequency: 'unknown' }), /频率/);
});

test('one-shot jobs do not overlap and failures are reviewable, not retried', async t => {
  const { open, task, advance } = setup(t);
  let finish, count = 0;
  const jobs = open(() => {
    count++;
    return new Promise((resolve, reject) => { finish = reject; });
  });
  const job = jobs.create({ ...task, frequency: 'once' });
  advance(62000);
  const running = jobs.tick();
  await jobs.tick();
  await assert.rejects(jobs.runNow(job.id), /运行/);
  assert.equal(count, 1);
  finish(new Error('套餐额度已用完'));
  await running;
  await jobs.tick();
  assert.equal(count, 1);
  assert.equal(jobs.state().jobs[0].paused, true);
  assert.match(jobs.state().queue[0].summary, /套餐额度/);
});

test('launching a closed app skips stale triggers without spending requests', async t => {
  const { open, calls, task, advance } = setup(t);
  const jobs = open();
  jobs.create(task);
  jobs.create({ ...task, frequency: 'once' });
  advance(48 * 3600000);
  jobs.start();
  t.after(jobs.stop);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 0);
  assert.equal(jobs.state().jobs.find(j => j.frequency === 'once').paused, true);
  assert.equal(jobs.state().jobs.find(j => j.frequency === 'daily').nextAt, task.at + 48 * 3600000);
});
