'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { createHistorySync } = require('../src/main/historySync');
const { createWebHistory } = require('../src/main/webHistory');

const email = 'first@example.test';
function turn(n) {
  return [
    { type: 'turn-started', turnId: 'turn-' + n, time: 1000 + n, text: '问题 ' + n, attachments: ['private.docx'], git: 'private' },
    { type: 'agent-delta', turnId: 'turn-' + n, delta: 'private' },
    { type: 'approval', turnId: 'turn-' + n, command: 'private' },
    { type: 'command-output', turnId: 'turn-' + n, delta: 'private' },
    { type: 'agent-message', turnId: 'turn-' + n, itemId: 'part', text: '回复 ' + n, time: 1500 + n },
    { type: 'turn-completed', turnId: 'turn-' + n, time: 2000 + n, usage: 'private' }
  ];
}
function fixture(t, upload) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'synthos-history-'));
  const row = { id: randomUUID(), project: '/private', title: '本机任务', model: 'gpt-6.2-sol', updatedAt: 2000 };
  const folder = path.join(directory, row.id);
  fs.mkdirSync(folder);
  const file = path.join(folder, 'events.json');
  const rows = [row];
  const sync = createHistorySync({ upload, intervalMs: 0, delayMs: 60000, retryMs: 60000 });
  const start = () => sync.start({ email, directory, rows: () => rows });
  start();
  t.after(() => { sync.stop(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { directory, file, row, rows, sync, start, write: events => fs.writeFileSync(file, JSON.stringify(events)) };
}

test('login syncs only finished conversation text, resumes from disk and sends incremental changes', async t => {
  const calls = [];
  const f = fixture(t, async (body, account) => {
    assert.equal(account, email);
    calls.push(body);
    return { id: 'web', changed: true };
  });
  const events = [...turn(1), ...turn(2).map(e => ({ ...e, localAction: true, text: 'private' })), ...turn(3).slice(0, -1)];
  f.write(events);
  await f.sync.flush();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].messages.map(m => [m.role, m.text]), [['user', '问题 1'], ['assistant', '回复 1']]);
  assert.doesNotMatch(JSON.stringify(calls), /private|attachments|approval|usage|example.test|workspace/);
  assert.equal(calls[0].known, false);
  f.sync.stop();
  f.start();
  await f.sync.flush();
  assert.equal(calls.length, 1);
  f.write([...turn(1), ...turn(3)]);
  f.row.updatedAt++;
  await f.sync.flush();
  assert.equal(calls[1].known, true);
  assert.deepEqual(calls[1].messages.map(m => m.text), ['问题 3', '回复 3']);
  f.row.pinned = true;
  f.row.title = '重命名';
  await f.sync.flush();
  assert.deepEqual(calls[2].messages, []);
  assert.equal(calls[2].pinned, true);
  assert.equal(calls[2].title, '重命名');
});

test('offline replay is idempotent and a web deletion is not silently reversed', async t => {
  const calls = [];
  const f = fixture(t, async body => {
    calls.push(body);
    if (calls.length === 1) throw new Error('offline');
    return calls.length === 2 ? { id: 'web', changed: false } : { removed: true };
  });
  f.write(turn(1));
  await f.sync.flush();
  await f.sync.flush();
  assert.deepEqual(calls[0], calls[1]);
  f.row.updatedAt++;
  f.write([...turn(1), ...turn(2)]);
  await f.sync.flush();
  assert.equal(calls[2].known, true);
  f.row.updatedAt++;
  await f.sync.flush();
  assert.equal(calls.length, 3);
  assert.equal(JSON.parse(fs.readFileSync(f.file)).length, 12);
});

test('pages large transcripts, trims no visible text and skips draft or attachment metadata', async t => {
  const calls = [];
  const f = fixture(t, async body => { calls.push(body); return { id: 'x', changed: true }; });
  const events = Array.from({ length: 67 }, (_, i) => turn(i)).flat();
  events[0].text = '';
  events[4].text = '🌱'.repeat(180000);
  f.row.title = 'private.docx';
  f.write(events);
  await f.sync.flush();
  assert.ok(calls.length >= 3);
  const messages = calls.flatMap(c => c.messages);
  assert.equal(messages.map(m => m.text).join('').split('问题 1')[0].includes(events[4].text), true);
  assert.equal(new Set(messages.map(m => m.id)).size, messages.length);
  for (const page of calls) {
    assert.ok(page.messages.length <= 50);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 1048576);
    assert.doesNotMatch(JSON.stringify(page), /private/);
  }
});

test('cancels pending work on logout and never reads another account or a linked event file', async t => {
  const entered = Promise.withResolvers(), parked = Promise.withResolvers();
  const f = fixture(t, async (body, account, signal) => {
    entered.resolve(signal);
    await parked.promise;
    return { id: 'old', changed: true };
  });
  f.write(turn(1));
  const running = f.sync.flush();
  const signal = await entered.promise;
  f.sync.stop();
  assert.equal(signal.aborted, true);
  parked.resolve();
  await running;
  assert.ok(!fs.existsSync(path.join(f.directory, 'history-sync.json')));
  const seen = [];
  const g = fixture(t, async body => { seen.push(body); return { id: 'x' }; });
  if (process.platform === 'win32') fs.linkSync(f.file, g.file);
  else fs.symlinkSync(f.file, g.file);
  await g.sync.flush();
  assert.deepEqual(seen, []);
});

test('only the main process can upload to the signed-in account and a different account cannot receive queued text', async () => {
  const calls = [];
  let user = email;
  const history = createWebHistory({ baseUrl: 'https://example.test', auth: {
    state: async () => ({ email: user, loggedIn: true }), getAccessToken: async () => 'fixture'
  }, fetchImpl: async (url, options) => {
    calls.push([url.pathname, JSON.parse(options.body)]);
    return Response.json({ id: 'web', changed: true });
  } });
  const body = { threadId: randomUUID(), messages: [] };
  const signal = new AbortController().signal;
  await history.upload(body, email, signal);
  user = 'second@example.test';
  await assert.rejects(history.upload(body, email, signal));
  assert.deepEqual(calls, [['/api/v1/synthos/desktop/history/sync', body]]);
});

test('text-only sync carries the selected effort and only completed pairs', async t => {
  const calls = [];
  const f = fixture(t, async body => { calls.push(body); return { id: 'web', changed: true }; });
  Object.assign(f.row, { textOnly: true, effort: 'high' });
  const pair = (n, status) => turn(n).map(e => e.type === 'turn-completed' ? { ...e, status } : e);
  f.write([...pair(1, 'interrupted'), ...pair(2, 'failed'), ...pair(3, 'completed')]);
  await f.sync.flush();
  assert.equal(calls[0].textOnly, true);
  assert.equal(calls[0].effort, 'high');
  assert.deepEqual(calls[0].messages.map(m => m.text), ['问题 3', '回复 3']);
});
