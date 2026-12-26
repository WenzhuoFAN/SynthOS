'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createThreads } = require('../src/main/threads');
const { createGit } = require('../src/main/git');
const { createGate } = require('../src/main/proxy');

function setup(t, overrides = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synthos-threads-')));
  const events = [];
  const opts = {
    root: path.join(dir, 'data'),
    defaultWorkspaceRoot: path.join(dir, 'work'),
    worktreeRoot: path.join(dir, 'trees'),
    codexPath: process.execPath,
    codexArgs: [path.join(__dirname, 'fixtures/fake-app-server')],
    git: createGit({ root: path.join(dir, 'reviews') }),
    proxyFactory: () => ({ start: async () => ({ port: 12345, localKey: 'fake' }) }),
    onEvent: event => events.push(event), ...overrides
  };
  const instances = [];
  function open(email = 'one@example.invalid') {
    const threads = createThreads(opts);
    threads.openAccount(email);
    instances.push(threads);
    return threads;
  }
  const threads = open();
  t.after(async () => {
    await Promise.all(instances.map(instance => instance.stop()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function wait(id, type) {
    for (let i = 0; i < 200; i++) {
      const event = events.find(e => e.localId === id && e.type === type);
      if (event) return event;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('missing ' + type);
  }
  return { threads, open, events, dir, wait };
}

test('a direct browser request skips Codex, billing and snapshots and survives restart without reopening', async t => {
  const urls = [];
  let modelStarts = 0;
  const { threads, open, events, wait } = setup(t, {
    openBrowser: async url => { urls.push(url); },
    proxyFactory: () => ({ start() { modelStarts++; throw new Error('unexpected model request'); } })
  });
  const { localId, workspace } = threads.ensureDefaultWorkspace();
  const text = '用浏览器打开亚马逊';
  const { turnId } = await threads.send({ text, attachments: [] }, localId);
  assert.equal((await wait(localId, 'turn-completed')).status, 'completed');
  assert.equal(modelStarts, 0);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /^https:\/\/www\.amazon\.(?:co\.jp|com)\/$/);
  assert.equal(threads.state().threadId, null);
  assert.equal(threads.busyAt(workspace), false);
  assert.equal(threads.state().running, false);
  assert.deepEqual((await threads.review({})).timeline, []);
  assert.ok(!events.some(e => ['usage', 'command', 'approval', 'error'].includes(e.type)));
  assert.deepEqual(events.filter(e => e.turnId === turnId).map(e => e.type), ['turn-started', 'agent-message', 'turn-completed']);
  await threads.stop();
  const saved = open().select(localId);
  assert.equal(saved.title, text);
  assert.match(saved.history.find(e => e.type === 'agent-message').text, /默认浏览器/);
  assert.equal(urls.length, 1);
});

test('a browser failure reports one local error, releases the lock and never falls back to a model', async t => {
  let calls = 0;
  const { threads, events, wait } = setup(t, { openBrowser: async () => { calls++; throw new Error('private OS detail'); } });
  const { localId, workspace } = threads.ensureDefaultWorkspace();
  await threads.send({ text: '打开 https://example.invalid/' });
  assert.equal((await wait(localId, 'turn-completed')).status, 'failed');
  assert.equal(calls, 1);
  const errors = events.filter(e => e.type === 'error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].retrying, false);
  assert.match(errors[0].message, /默认浏览器/);
  assert.equal(errors[0].url, 'https://example.invalid/');
  assert.ok(!JSON.stringify(events).includes('private OS detail'));
  assert.equal(threads.busyAt(workspace), false);
  await assert.rejects(threads.send({ text: '用浏览器打开 file:///tmp/file.txt' }), /网址|链接/);
  assert.equal(threads.state().running, false);
  assert.equal(calls, 1);
});

test('browser approval, rejection and stop are scoped to the initiating thread', async t => {
  const urls = [];
  const { threads, events, wait } = setup(t, { getPreferences: () => ({ permissionMode: 'ask' }),
    openBrowser: async url => { urls.push(url); } });
  const { localId, workspace } = threads.ensureDefaultWorkspace();
  const input = { text: '打开 https://example.invalid/' };
  await threads.send(input);
  const approval = await wait(localId, 'approval');
  assert.equal(approval.kind, 'browser');
  assert.equal(approval.url, 'https://example.invalid/');
  assert.ok(threads.state().pending);
  const other = threads.newThread();
  assert.throws(() => threads.approve({ localId: other.localId, requestId: approval.requestId, decision: 'accept' }), /审批/);
  threads.approve({ localId, requestId: approval.requestId, decision: 'decline' });
  assert.equal(threads.busyAt(workspace), false);
  assert.equal(threads.state(localId).pending, false);
  threads.select(localId);
  await threads.send(input);
  const next = events.findLast(e => e.type === 'approval');
  await threads.interrupt(localId);
  assert.equal(threads.state().running, false);
  assert.throws(() => threads.approve({ localId, requestId: next.requestId, decision: 'accept' }), /审批/);
  assert.deepEqual(urls, []);
  await threads.send(input);
  const last = events.findLast(e => e.type === 'approval');
  threads.approve({ localId, requestId: last.requestId, decision: 'accept' });
  assert.throws(() => threads.approve({ localId, requestId: last.requestId, decision: 'accept' }), /审批/);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(urls, ['https://example.invalid/']);
  assert.equal(threads.state().running, false);
});

test('browser only handles manual, unattached requests, independent of skill, automated or terminal actions', async t => {
  const { threads, events } = setup(t, {
    openBrowser: async () => { throw new Error('unexpected browser call'); },
    proxyFactory: () => ({ start() { throw new Error('sent to regular task handler'); } })
  });
  const { workspace } = threads.ensureDefaultWorkspace();
  const text = '用浏览器打开亚马逊';
  fs.writeFileSync(path.join(workspace, 'source.md'), 'test');
  await assert.rejects(threads.send({ text, attachments: ['source.md'] }), /regular task handler/);
  await assert.rejects(threads.send({ text: '/review ' + text }), /regular task handler/);
  await assert.rejects(threads.send({ text: text + '并搜索手机' }), /regular task handler/);
  const job = await threads.runAutomation({ name: 'test', project: null, prompt: text });
  assert.equal(job.status, 'failed');
  assert.match(job.summary, /regular task handler/);
  assert.ok(!events.some(event => event.localAction));
});

test('local and cleartext destinations or a user risk rule require a deliberate browser approval', async t => {
  const urls = [];
  const { threads, events } = setup(t, { getPreferences: () => ({ riskCommands: ['restricted', '谷歌'] }),
    openBrowser: async url => { urls.push(url); } });
  const { localId } = threads.ensureDefaultWorkspace();
  for (const target of ['https://127.0.0.1', 'https://[::1]/', 'https://localhost', 'http://example.invalid',
    'https://private.local', 'https://example.invalid:8443', 'https://restricted.invalid', '谷歌']) {
    const { turnId } = await threads.send({ text: '用浏览器打开 ' + target });
    const approval = events.find(e => e.turnId === turnId && e.type === 'approval');
    assert.ok(approval?.danger, target);
    threads.approve({ localId, requestId: approval.requestId, decision: 'decline' });
  }
  assert.deepEqual(urls, []);
});

test('a late OS callback cannot reopen or finish a newer turn after stop', async t => {
  const callbacks = [];
  const { threads, events } = setup(t, { openBrowser: () => new Promise(resolve => callbacks.push(resolve)) });
  const { localId, workspace } = threads.ensureDefaultWorkspace();
  const input = { text: '打开 https://example.invalid' };
  const first = await threads.send(input);
  assert.ok(threads.busyAt(workspace));
  await assert.rejects(threads.send(input), /任务/);
  await threads.interrupt(localId);
  const next = await threads.send(input);
  callbacks[0]();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(threads.state().running);
  callbacks[1]();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events.filter(e => e.type === 'turn-completed').map(e => [e.turnId, e.status]),
    [[first.turnId, 'interrupted'], [next.turnId, 'completed']]);
  assert.equal(threads.busyAt(workspace), false);
});

test('navigation keeps the previous Codex context, Git last-turn review and non-Git undo point', async t => {
  const { dir, threads, wait, events } = setup(t, { openBrowser: async () => {} });
  for (const git of [true, false]) {
    const folder = path.join(dir, git ? 'git folder' : 'documents');
    fs.mkdirSync(folder);
    if (git) require('node:child_process').execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: folder });
    fs.writeFileSync(path.join(folder, 'example.txt'), 'before');
    const { localId } = threads.create(folder);
    const first = await threads.send({ text: 'make a change' }, localId);
    await wait(localId, 'approval');
    await threads.interrupt(localId);
    const previous = threads.state(localId);
    const review = await threads.review({ localId, scope: 'last' });
    if (git) assert.ok(previous.lastReview && review.files.length > 0);
    else assert.ok(review.timeline[0].undoable);
    const { turnId } = await threads.send({ text: '打开 https://example.invalid' }, localId);
    assert.ok(events.some(e => e.turnId === turnId && e.type === 'turn-completed'));
    assert.equal(threads.state(localId).threadId, previous.threadId);
    assert.equal(threads.state(localId).lastReview, previous.lastReview);
    assert.deepEqual(await threads.review({ localId, scope: 'last' }), review);
    if (!git) {
      assert.equal((await threads.undo(first.turnId, localId)).restored, true);
      assert.equal(fs.readFileSync(path.join(folder, 'example.txt'), 'utf8'), 'before');
    }
  }
});

test('a local browser handoff does not require access to a revoked model or change model selection', async t => {
  const urls = [];
  const model = 'claude-fixture';
  let entitled = true;
  const { threads } = setup(t, { getModels: () => entitled ? ['gpt-6.2-sol', model] : ['gpt-6.2-sol'],
    openBrowser: async url => urls.push(url) });
  threads.ensureDefaultWorkspace();
  threads.setModel(model);
  entitled = false;
  await threads.send({ text: '用浏览器打开 https://example.invalid' });
  assert.equal(threads.state().model, model);
  assert.deepEqual(urls, ['https://example.invalid/']);
  await assert.rejects(threads.send({ text: '问答对话' }), /Claude/);
});

test('independent workspaces route identical RPC request IDs to the right thread and preserve unread history by account', async t => {
  const { threads, wait, open } = setup(t);
  const first = threads.ensureDefaultWorkspace();
  assert.equal(first.permissionMode, 'auto');
  await threads.send({ text: 'First thread' });
  await wait(first.localId, 'approval');
  const second = threads.newThread();
  assert.notEqual(second.workspace, first.workspace);
  await threads.send({ text: 'Second thread' });
  const approval = await wait(second.localId, 'approval');
  assert.equal(threads.list().filter(row => row.running).length, 2);
  threads.approve({ requestId: approval.requestId, decision: 'decline', localId: first.localId });
  await wait(first.localId, 'turn-completed');
  assert.equal(threads.state().running, true);
  assert.equal(threads.list().find(row => row.id === first.localId).unread, true);
  await threads.interrupt(second.localId);
  assert.equal((await wait(second.localId, 'turn-completed')).status, 'interrupted');
  assert.equal(threads.state().running, false);
  const current = threads.select(first.localId);
  assert.equal(current.title, 'First thread');
  assert.ok(current.history.some(e => e.type === 'agent-message' && e.text === '完成'));
  assert.equal(threads.list().some(row => row.unread), false);
  await threads.stop();
  const other = open('other@example.invalid');
  assert.deepEqual(other.list(), []);
  assert.throws(() => other.select(first.localId), /对话/);
  const reopened = open();
  const restored = reopened.select(first.localId);
  assert.equal(restored.threadId, 'thread-1');
  assert.equal(restored.workspace, first.workspace);
  assert.equal(restored.running, false);
  assert.equal(restored.history.filter(e => e.type === 'turn-completed').length, 1);
  const review = await reopened.review({});
  assert.equal(review.git, false);
  assert.equal(review.timeline[0].text, 'First thread');
  assert.equal((await reopened.undo(review.timeline[0].turnId)).restored, true);
  assert.equal(fs.existsSync(path.join(first.workspace, 'example.txt')), false);
  assert.equal((await reopened.review({})).timeline[0].undoable, false);
});

test('a second thread cannot write into the active snapshot and interrupt releases the directory lock', async t => {
  const { threads, wait, dir } = setup(t);
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  const first = threads.setWorkspace(project);
  await threads.send({ text: 'one' });
  await wait(first.localId, 'approval');
  const next = threads.newThread();
  assert.equal(next.project, project);
  await assert.rejects(threads.send({ text: 'two' }), /Worktree|目录/);
  await threads.interrupt(first.localId);
  assert.equal(threads.list().some(row => row.running), false);
  assert.throws(() => threads.setEffort('unknown'), /推理/);
  assert.equal(threads.setEffort('xhigh').effort, 'xhigh');
  assert.equal(threads.select(first.localId).effort, 'medium');
  assert.equal(threads.select(next.localId).effort, 'xhigh');
  assert.equal(threads.busyAt(project), false);
});

test('all loopback proxies share account capacity, cancellation wakes waiters and does not leak a slot', async () => {
  const gate = createGate(() => ({ concurrency: 1 }));
  const leader = new AbortController(), waiting = new AbortController();
  const release = await gate.acquire(leader.signal);
  const cancelled = gate.acquire(waiting.signal);
  waiting.abort();
  await assert.rejects(cancelled, /closed/);
  let running = false;
  const next = gate.acquire(leader.signal).then(done => { running = true; done(); });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(running, false);
  release();
  await next;
  assert.equal(running, true);
});

test('pin order, rename, copy and archive survive switching and deletion is guarded while running', async t => {
  const { threads, wait, open } = setup(t);
  const a = threads.ensureDefaultWorkspace().localId;
  const b = threads.newThread().localId;
  await threads.action(a, 'pin');
  await threads.action(a, 'rename', '   Audit project   ');
  assert.equal(threads.list()[0].id, a);
  assert.equal(threads.list()[0].title, 'Audit project');
  await assert.rejects(threads.action(a, 'rename', '  '), /名称/);
  await threads.action(a, 'archive');
  assert.equal(threads.list()[0].archived, true);
  await threads.action(a, 'restore');
  threads.select(a);
  await threads.send({ text: 'Hello world' });
  await wait(a, 'approval');
  assert.equal(await threads.action(a, 'copy-id'), 'thread-1');
  assert.match(await threads.action(a, 'copy-summary'), /Hello world/);
  await assert.rejects(threads.action(a, 'archive'), /运行/);
  await assert.rejects(threads.action(a, 'delete'), /确认/);
  await threads.action(a, 'delete', { stop: true });
  assert.equal(threads.state().localId, b);
  assert.throws(() => threads.select(a), /对话/);
  await threads.stop();
  assert.deepEqual(open().list().map(row => row.id), [b]);
});

test('automation creates an isolated background thread, waits for approval and never takes focus', async t => {
  const { threads, events, wait } = setup(t);
  const user = threads.ensureDefaultWorkspace();
  const result = threads.runAutomation({ project: null, name: 'Night report', prompt: 'work a little' });
  const task = threads.list().find(row => row.title === 'Night report');
  assert.ok(task);
  assert.equal(threads.state().localId, user.localId);
  assert.notEqual(threads.state(task.id).workspace, user.workspace);
  const approval = await wait(task.id, 'approval');
  assert.ok(events.some(e => e.type === 'threads' && e.threads.some(t => t.id === task.id && t.pending)));
  threads.approve({ localId: task.id, requestId: approval.requestId, decision: 'decline' });
  assert.deepEqual(await result, { threadId: task.id, status: 'completed', summary: '完成' });
  assert.equal(threads.state().localId, user.localId);
  assert.equal(threads.list().find(t => t.id === task.id).unread, true);
});

test('a failed automation reports the error with its thread link', async t => {
  const { threads } = setup(t);
  threads.ensureDefaultWorkspace();
  const result = await threads.runAutomation({ name: 'Test', project: null, prompt: 'error' });
  assert.equal(result.status, 'failed');
  assert.ok(threads.list().find(item => item.id === result.threadId));
  assert.match(result.summary, /网关暂时不可用/);
});

test('sequential threads in one project keep distinct snapshots even when the CLI reuses turn IDs', async t => {
  const { dir, threads, wait } = setup(t);
  const project = path.join(dir, 'shared');
  fs.mkdirSync(project);
  for (let n = 0; n < 2; n++) {
    const row = threads.create(project);
    fs.writeFileSync(path.join(project, 'example.txt'), 'before-' + n);
    await threads.send({ text: 'task-' + n });
    await wait(row.localId, 'approval');
    await threads.interrupt(row.localId);
    const { timeline } = await threads.review({ localId: row.localId });
    assert.equal((await threads.undo(timeline[0].turnId, row.localId)).restored, true);
    assert.equal(fs.readFileSync(path.join(project, 'example.txt'), 'utf8'), 'before-' + n);
  }
});

test('changing the non-Git snapshot limit expires older restore points across threads without losing history', async t => {
  const { dir, threads, wait } = setup(t, { getPreferences: () => ({ snapshots: 1 }) });
  const project = path.join(dir, 'shared');
  fs.mkdirSync(project);
  const ids = [];
  for (const text of ['First', 'Second']) {
    const { localId } = threads.create(project);
    ids.push(localId);
    fs.writeFileSync(path.join(project, 'example.txt'), text);
    await threads.send({ text });
    await wait(localId, 'approval');
    await threads.interrupt(localId);
  }
  const older = (await threads.review({ localId: ids[0] })).timeline[0];
  assert.equal(older.expired, true);
  assert.equal(older.undoable, false);
  assert.equal(threads.select(ids[0]).history.find(e => e.type === 'turn-completed').expired, true);
  await assert.rejects(threads.undo(older.turnId, ids[0]), /快照已过期/);
  assert.equal((await threads.review({ localId: ids[1] })).timeline[0].undoable, true);
  assert.equal(fs.readFileSync(path.join(project, 'example.txt'), 'utf8'), 'after');
});

test('an annual thread never silently falls back to GPT after revocation or restart', async t => {
  const { MODELS } = require('../src/main/policy');
  const model = 'claude-fixture';
  let models = [...MODELS, model];
  const { threads, open } = setup(t, { getModels: () => models });
  const first = threads.ensureDefaultWorkspace();
  assert.ok(first.models.includes(model));
  assert.equal(threads.setModel(model).model, model);
  models = MODELS;
  assert.deepEqual(threads.state().models, MODELS);
  assert.throws(() => threads.setModel(model), /不支持/);
  await assert.rejects(threads.send({ text: 'No fallback' }), /Claude/);
  const resumed = open();
  assert.equal(resumed.state().model, model);
  await assert.rejects(resumed.send({ text: 'No fallback' }), /Claude/);
  assert.equal(resumed.setModel(MODELS[0]).model, MODELS[0]);
});
