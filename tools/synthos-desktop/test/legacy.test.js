'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const date = '2026-12-20T15:21:44.000Z';
const row = (type, payload) => ({ timestamp: date, type, payload });
const event = (type, fields) => row('event_msg', { type, ...fields });
const message = (role, text) => row('response_item', { type: 'message', role,
  content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] });
function turn(prompt = '只回复 OK', answer = 'OK', id = randomUUID()) {
  return [
    event('task_started', { turn_id: id }),
    message('developer', 'internal only'), message('user', '<environment_context>\n private \n</environment_context>'),
    row('turn_context', { turn_id: id, model: 'gpt-6.2-sol', effort: 'low', approval_policy: 'never' }),
    message('user', prompt),
    event('item_completed', { turn_id: id, item: { type: 'UserMessage', id: randomUUID(), content: [{ type: 'text', text: prompt }] } }),
    event('item_completed', { turn_id: id, item: { type: 'AgentMessage', id: randomUUID(), content: [{ type: 'Text', text: answer }] } }),
    message('assistant', answer),
    row('token_usage_record', { turn_id: id, turn_token_usage: { input_tokens: 11832, output_tokens: 5 } }),
    event('task_complete', { turn_id: id, last_agent_message: answer })
  ];
}

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synthos-legacy-')));
  const home = path.join(dir, 'codex');
  const project = path.join(dir, '项目');
  const defaultWorkspaceRoot = path.join(dir, 'SynthOS Workspace');
  fs.mkdirSync(project);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  function write({ id = randomUUID(), cwd = project, rows = turn(), meta = {}, archived = false } = {}) {
    const folder = path.join(home, archived ? 'archived_sessions' : 'sessions/2026/12/21');
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, 'rollout-2026-12-21T00-21-44-' + id + '.jsonl');
    const header = row('session_meta', { session_id: id, id, timestamp: date, cwd, account_scoped: true,
      originator: 'synthos_desktop', model_provider: 'synthos', base_instructions: 'private', ...meta });
    fs.writeFileSync(file, [header, ...rows].map(x => JSON.stringify(x)).join('\n') + '\n');
    return { id, file, digest: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
  }
  return { dir, home, project, defaultWorkspaceRoot, write };
}

test('0.3.x paginated rollouts keep identical turns, collapse mirrored messages and omit internal context', async t => {
  const { readRollout } = require('../src/main/legacy');
  const { write, project } = fixture(t);
  const first = randomUUID(), second = randomUUID();
  const { id, file, digest } = write({ rows: [...turn('只回复 OK', 'OK', first), ...turn('只回复 OK', 'OK', second)] });
  const result = await readRollout(file);
  assert.equal(result.id, id);
  assert.equal(result.workspace, project);
  assert.equal(result.digest, digest);
  assert.equal(result.model, 'gpt-6.2-sol');
  assert.equal(result.effort, 'low');
  assert.equal(result.updatedAt, Date.parse(date));
  assert.deepEqual(result.lastUsage, { inputTokens: 23664, outputTokens: 10 });
  const types = ['turn-started', 'agent-message', 'usage', 'turn-completed'];
  assert.deepEqual(result.events.map(e => e.type), [...types, ...types]);
  assert.deepEqual(result.events.filter(e => e.text).map(e => e.text), ['只回复 OK', 'OK', '只回复 OK', 'OK']);
  assert.deepEqual(result.events.filter(e => e.type === 'turn-started').map(e => e.turnId), [first, second]);
  assert.doesNotMatch(JSON.stringify(result.events), /internal|private|environment_context|never/);
  assert.ok(result.events.every(e => !e.undoable));
});

test('older message formats preserve files, multi-part answers, repeated prompts and interruptions', async t => {
  const { readRollout } = require('../src/main/legacy');
  const { write } = fixture(t);
  const attachment = '[已附带工作区文件]\n- 订单 资料.txt\n- x/说明.md\n\n读文件';
  const { file } = write({ rows: [
    event('task_started', { turn_id: randomUUID() }),
    message('user', attachment), event('user_message', { message: attachment }),
    message('assistant', '第一段'), message('assistant', '第二段'),
    event('token_count', { info: { total_token_usage: { input_tokens: 90, output_tokens: 11 } } }),
    event('task_complete', { last_agent_message: '第二段' }),
    message('user', '同一提问'), message('assistant', '答复'),
    message('user', '同一提问'), event('turn_aborted', { reason: 'interrupted' }),
    event('task_started', { turn_id: randomUUID() }), event('user_message', { message: '未完成' })
  ] });
  const { events, lastUsage } = await readRollout(file);
  assert.deepEqual(events[0].attachments, ['订单 资料.txt', 'x/说明.md']);
  assert.deepEqual(events.filter(x => x.text).map(x => x.text),
    ['读文件', '第一段', '第二段', '同一提问', '答复', '同一提问', '未完成']);
  assert.deepEqual(events.filter(x => x.type === 'turn-completed').map(x => x.status),
    ['completed', 'completed', 'interrupted', 'interrupted']);
  assert.deepEqual(lastUsage, { inputTokens: 90, outputTokens: 11 });
});

test('project matching uses full canonical paths and the exact old default session layout on both OSes', () => {
  const { classifyWorkspace } = require('../src/main/legacy');
  const base = '/Documents/SynthOS Workspace';
  const session = 'session-20261221-002144-2';
  assert.equal(classifyWorkspace(base + '/' + session, base, [], 'darwin'), null);
  assert.equal(classifyWorkspace('/other/' + session, base, [], 'darwin'), '/other/' + session);
  assert.equal(classifyWorkspace('/old/project', base, ['/new/project'], 'darwin'), '/old/project');
  assert.equal(classifyWorkspace('\\\\?\\C:\\USERS\\我的项目\\','D:\\root',['C:\\Users\\我的项目'],'win32'), 'C:\\Users\\我的项目');
  assert.equal(classifyWorkspace('c:\\Root\\' + session, 'C:\\root', [], 'win32'), null);
  for (const invalid of ['../dir', '', 'C:relative', '\\\\server\\share', 'C:\\folder\\..\\x']) {
    assert.throws(() => classifyWorkspace(invalid, 'C:\\root', [], 'win32'));
  }
});

test('discovery filters foreign sessions, broken records, links and conflicting copies without hiding valid siblings', async t => {
  const { discoverLegacy } = require('../src/main/legacy');
  const config = fixture(t);
  const { write, home, defaultWorkspaceRoot } = config;
  const a = write();
  const b = write({ archived: true, cwd: path.join(defaultWorkspaceRoot, 'session-20261221-002144') });
  write({ meta: { originator: 'other_app' } });
  write({ meta: { model_provider: 'other' } });
  write({ meta: { id: '../malicious' } });
  write({ rows: [message('developer', 'internal only')] });
  const broken = write();
  fs.appendFileSync(broken.file, '{"interrupted"');
  const conflict = write();
  write({ id: conflict.id, archived: true, rows: turn('different') });
  fs.copyFileSync(a.file, path.join(home, 'archived_sessions', path.basename(a.file)));
  if (process.platform !== 'win32') {
    const link = write();
    fs.renameSync(link.file, path.join(config.dir, 'outside'));
    fs.symlinkSync(path.join(config.dir, 'outside'), link.file);
  }
  const { candidates, skipped } = await discoverLegacy(config);
  assert.deepEqual(candidates.map(c => c.id).sort(), [a.id, b.id].sort());
  assert.equal(candidates.find(c => c.id === a.id).archived, false);
  assert.equal(candidates.find(c => c.id === b.id).project, null);
  assert.equal(candidates.find(c => c.id === b.id).archived, true);
  assert.ok(skipped >= 3);
  assert.equal(fs.readFileSync(broken.file, 'utf8').endsWith('{"interrupted"'), true);
});

function desktop(t, overrides = {}) {
  const { createThreads } = require('../src/main/threads');
  const config = fixture(t);
  const { dir, project, defaultWorkspaceRoot } = config;
  const root = path.join(dir, 'threads');
  const known = [project];
  const options = { root, defaultWorkspaceRoot, skillsHome: dir, worktreeRoot: path.join(dir, 'trees'),
    getProjects: () => known, projectAllowed: name => known.includes(name), ...overrides };
  const instances = [];
  const open = (email = 'One@example.invalid') => {
    const store = createThreads(options);
    store.openAccount(email);
    instances.push(store);
    return store;
  };
  const account = path.join(root, createHash('sha256').update('one@example.invalid').digest('hex').slice(0, 24));
  const index = path.join(account, 'threads.json');
  t.after(async () => { for (const instance of instances) await instance.stop(); });
  return { ...config, account, index, known, open };
}

test('shared 0.3.x sessions need explicit per-account ownership and never overwrite matching 0.4.x titles or logs', async t => {
  const { open, write, account, index, project } = desktop(t);
  const old = write();
  const before = fs.readFileSync(old.file);
  const one = open();
  const current = one.create(project, { title: '只回复 OK' });
  await one.action(current.localId, 'pin');
  const existing = JSON.parse(fs.readFileSync(index)).threads[0];
  const oldLog = path.join(account, current.localId, 'events.json');
  fs.mkdirSync(path.dirname(oldLog));
  fs.writeFileSync(oldLog, '[{"type":"note","text":"preserve exact bytes"}]\n');
  const scan = await one.scanLegacy();
  assert.equal(scan.pending.length, 1);
  const key = scan.pending[0].token;
  assert.match(key, /^[0-9a-f-]{36}$/);
  assert.notEqual(key, old.id);
  // Check every field instead of matching arbitrary user-controlled project names.
  assert.deepEqual(scan, { pending: [{ token: key, project, updatedAt: Date.parse(date),
    turns: 1, archived: false, suffix: old.id.slice(-8) }], imported: 0, skipped: 0 });
  assert.equal(one.list().length, 1);
  await assert.rejects(one.importLegacy(['invented-token']), /重新|无效/);
  const result = await one.importLegacy([key, key]);
  assert.equal(result.imported, 1);
  assert.equal(result.pending.length, 0);
  assert.equal(one.state().id, current.localId);
  assert.equal(one.list().length, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(index)).threads[0], existing);
  assert.equal(fs.readFileSync(oldLog, 'utf8'), '[{"type":"note","text":"preserve exact bytes"}]\n');
  const imported = one.list().find(item => item.legacy);
  assert.equal(imported.title, current.title);
  assert.equal(imported.project, project);
  const state = one.select(imported.id);
  assert.equal(state.threadId, old.id);
  assert.equal(state.permissionMode, 'auto');
  assert.equal(state.history[1].text, 'OK');
  assert.equal(state.history.filter(e => e.type === 'turn-started').length, 1);
  const copied = path.join(account, imported.id, 'codex/sessions/2026/12/21', path.basename(old.file));
  assert.deepEqual(fs.readFileSync(copied), before);
  assert.deepEqual(fs.readFileSync(old.file), before);
  await one.action(imported.id, 'rename', '保留改名');
  await one.action(imported.id, 'archive');
  assert.equal((await one.scanLegacy()).pending.length, 0);
  await one.stop();
  const other = open('other@example.invalid');
  assert.equal((await other.scanLegacy()).pending.length, 0);
  assert.throws(() => other.select(imported.id), /找不到/);
  await other.stop();
  const back = open('ONE@example.invalid');
  assert.equal((await back.scanLegacy()).imported, 0);
  const restored = back.list().find(item => item.id === imported.id);
  assert.equal(restored.title, '保留改名');
  assert.equal(restored.archived, true);
  await back.action(imported.id, 'delete');
  await back.stop();
  const restart = open();
  assert.equal((await restart.scanLegacy()).pending.length, 0);
  assert.equal(restart.list().length, 1);
  assert.deepEqual(fs.readFileSync(old.file), before);
});

test('different users can claim different sessions, stale selections and changed files are rejected', async t => {
  const { open, write, defaultWorkspaceRoot, project } = desktop(t);
  const one = open();
  const old = write();
  const cwd = path.join(defaultWorkspaceRoot, 'session-20261221-002144');
  const second = write({ cwd });
  const scan = await one.scanLegacy();
  assert.equal(scan.pending.length, 2);
  const custom = scan.pending.find(x => x.project === project);
  const otherToken = scan.pending.find(x => x.project === null).token;
  await one.importLegacy([custom.token]);
  assert.equal(one.list().length, 1);
  assert.equal(one.select(one.list()[0].id).threadId, old.id);
  await one.stop();
  one.openAccount('two@example.invalid');
  const next = await one.scanLegacy();
  assert.equal(next.pending.length, 1);
  await assert.rejects(one.importLegacy([otherToken]), /重新|无效/);
  fs.appendFileSync(second.file, '\n');
  await assert.rejects(one.importLegacy([next.pending[0].token]), /变化|重新/);
  assert.equal(one.list().length, 0);
  const latest = await one.scanLegacy();
  await one.importLegacy([latest.pending[0].token]);
  const state = one.select(one.list()[0].id);
  assert.equal(state.project, null);
  assert.equal(state.workspace, cwd);
  assert.equal(state.readOnly, true);
});

test('unknown or removed project stays visible but read-only until that exact directory is selected again', async t => {
  const { open, write, known, project } = desktop(t);
  known.pop();
  write();
  const store = open();
  await store.importLegacy((await store.scanLegacy()).pending.map(x => x.token));
  const chat = store.select(store.list()[0].id);
  assert.equal(chat.project, project);
  assert.equal(chat.readOnly, true);
  assert.equal(chat.history[1].text, 'OK');
  await assert.rejects(store.send({ text: 'never run' }), /只读|重新添加/);
  await assert.rejects(store.runTerminal(chat.id, 'pwd'), /只读|重新添加/);
  assert.equal((await store.review()).git, false);
  known.push(project);
  assert.equal(store.select(chat.id).readOnly, false);
  fs.rmdirSync(project);
  assert.equal(store.select(chat.id).readOnly, true);
  assert.equal(store.ensureDefaultWorkspace().localId, chat.id);
});

test('interruption between reserving, copying and indexing retries only for the confirmed owner', async t => {
  const { open, write, account, index, project, dir } = desktop(t);
  // Windows temporary paths can have a short alias. Exercise an aliased parent
  // on both platforms and reject links introduced below the account directory.
  const realRoot = path.join(dir, 'Long physical path');
  fs.mkdirSync(realRoot);
  fs.symlinkSync(realRoot, path.dirname(account), 'junction');
  const old = write();
  const other = write();
  const third = write();
  const redirected = write(), linked = randomUUID();
  const active = randomUUID(), recovered = randomUUID(), partial = randomUUID(), conflicting = randomUUID();
  fs.mkdirSync(account, { recursive: true });
  const claims = Object.fromEntries([[old, recovered], [other, partial], [third, conflicting]].map(([s, id]) =>
    [s.id, { state: 'pending', digest: s.digest, localId: id }]));
  claims[redirected.id] = { state: 'pending', digest: redirected.digest, localId: linked };
  const original = { id: active, project, workspace: project, title: '原有线程', threadId: randomUUID(), pinned: true };
  fs.writeFileSync(index, JSON.stringify({ custom: 42, activeId: active, threads: [original], legacyImports: claims }));
  const { readRollout } = require('../src/main/legacy');
  const recoveredDir = path.join(account, recovered);
  const sessions = path.join(recoveredDir, 'codex/sessions/2026/12/21');
  fs.mkdirSync(sessions, { recursive: true });
  fs.copyFileSync(old.file, path.join(sessions, path.basename(old.file)));
  fs.writeFileSync(path.join(recoveredDir, 'events.json'), JSON.stringify((await readRollout(old.file)).events));
  const outside = path.join(dir, 'not a thread');
  const external = path.join(outside, 'codex/sessions/2026/12/21');
  fs.mkdirSync(external, { recursive: true });
  fs.copyFileSync(redirected.file, path.join(external, path.basename(redirected.file)));
  fs.writeFileSync(path.join(outside, 'events.json'), JSON.stringify((await readRollout(redirected.file)).events));
  fs.symlinkSync(outside, path.join(account, linked), 'junction');
  fs.mkdirSync(path.join(account, conflicting));
  const locked = path.join(account, conflicting, 'events.json');
  fs.writeFileSync(locked, 'must stay byte-for-byte');
  const outsider = open('unrelated@example.invalid');
  assert.equal((await outsider.scanLegacy()).pending.length, 0);
  await outsider.stop();
  const store = open();
  const result = await store.scanLegacy();
  assert.equal(result.imported, 2);
  assert.equal(result.skipped, 2);
  assert.equal(result.pending.length, 0);
  assert.equal(store.state().localId, active);
  assert.equal(fs.readFileSync(locked, 'utf8'), 'must stay byte-for-byte');
  assert.deepEqual(store.list().map(item => item.id).sort(), [active, recovered, partial].sort());
  assert.equal((await store.scanLegacy()).imported, 0);
  const data = JSON.parse(fs.readFileSync(index));
  assert.deepEqual(data.threads[0], original);
  assert.equal(data.custom, 42);
});

test('existing thread IDs across accounts, even archived, take precedence over every old copy', async t => {
  const { open, write, account, index, project } = desktop(t);
  const old = write();
  fs.mkdirSync(account, { recursive: true });
  const row = { id: randomUUID(), title: '已有内容', threadId: old.id, workspace: project, project, archived: true };
  const json = JSON.stringify({ activeId: null, threads: [row] });
  fs.writeFileSync(index, json);
  for (const email of ['one@example.invalid', 'two@example.invalid']) {
    const store = open(email);
    assert.deepEqual(await store.scanLegacy(), { pending: [], imported: 0, skipped: 0 });
    await store.stop();
  }
  assert.equal(fs.readFileSync(index, 'utf8'), json);
});

test('simultaneous confirmations and logout while scanning cannot duplicate or move a claim', async t => {
  const { open, write } = desktop(t);
  write();
  const store = open();
  const tokens = (await store.scanLegacy()).pending.map(x => x.token);
  const imports = await Promise.allSettled([store.importLegacy(tokens), store.importLegacy(tokens)]);
  assert.equal(imports.filter(x => x.status === 'fulfilled' && x.value.imported === 1).length, 1);
  assert.equal(store.list().length, 1);
  write();
  const pending = store.scanLegacy();
  await Promise.all([assert.rejects(pending), store.stop()]);
  store.openAccount('two@example.invalid');
  assert.equal(store.list().length, 0);
  assert.equal((await store.scanLegacy()).pending.length, 1);
});

test('a corrupted or duplicated index must not be overwritten during startup or migration', async t => {
  const { open, write, account, index, project } = desktop(t);
  write();
  const original = { id: randomUUID(), workspace: project, title: 'keep me' };
  fs.mkdirSync(account, { recursive: true });
  for (const value of ['{', '[]', '{"threads":false}', JSON.stringify({ threads: [original, original] })]) {
    fs.writeFileSync(index, value);
    assert.throws(() => open(), /索引|读取/);
    assert.equal(fs.readFileSync(index, 'utf8'), value);
  }
});

test('an index replaced after startup is preserved instead of being overwritten during an import', async t => {
  const { open, write, project, index } = desktop(t);
  write();
  const one = open();
  one.create(project);
  const scan = await one.scanLegacy();
  const disk = JSON.parse(fs.readFileSync(index));
  disk.threads.push({ id: randomUUID(), workspace: project, title: 'updated elsewhere' });
  fs.writeFileSync(index, JSON.stringify(disk));
  await assert.rejects(one.importLegacy(scan.pending.map(x => x.token)), /索引|变化/);
  assert.deepEqual(JSON.parse(fs.readFileSync(index)), disk);
});

test('incomplete, conflicting and replayed event streams cannot lose a real question or repeat an answer', async t => {
  const { write } = fixture(t);
  const { readRollout } = require('../src/main/legacy');
  const turnId = randomUUID();
  const item = { type: 'AgentMessage', id: randomUUID(), content: [{ type: 'Text', text: '回答' }] };
  const { file } = write({ rows: [
    event('task_started', { turn_id: turnId }), event('user_message', { message: '问一' }),
    event('item_completed', { turn_id: turnId, item }), event('item_completed', { turn_id: turnId, item }),
    event('task_complete', { last_agent_message: '回答' }),
    event('user_message', { message: '问二' }), event('agent_message', { message: '二' }),
    event('user_message', { message: '问三' }), event('agent_message', { message: '三' })
  ] });
  const result = await readRollout(file);
  assert.deepEqual(result.events.filter(e => e.text).map(e => e.text), ['问一', '回答', '问二', '二', '问三', '三']);
});

test('restore keeps 101 turns, never adopts an old full-access setting and keeps app defaults safe', async t => {
  const { open, write } = desktop(t, { getPreferences: () => ({ permissionMode: 'full' }) });
  write({ rows: Array.from({ length: 101 }, (_, i) => turn('prompt ' + i, 'same response')).flat() });
  const one = open();
  await one.importLegacy((await one.scanLegacy()).pending.map(x => x.token));
  const thread = one.select(one.list()[0].id);
  assert.equal(thread.permissionMode, 'auto');
  assert.equal(thread.history.filter(e => e.type === 'agent-message').length, 101);
  assert.equal(thread.history[0].text, 'prompt 0');
});

test('rollout file handles close before the containing directory can be moved on Windows', async t => {
  const { write } = fixture(t);
  const { readRollout } = require('../src/main/legacy');
  const createReadStream = fs.createReadStream;
  const handles = [];
  t.mock.method(fs, 'createReadStream', (...args) => {
    const stream = createReadStream(...args);
    handles.push(stream);
    return stream;
  });
  await readRollout(write().file);
  assert.ok(handles.length > 0 && handles.every(handle => handle.closed));
});

test('a transient Windows directory lock during publication can recover without a second import', async t => {
  const { open, write } = desktop(t);
  const old = write();
  const store = open();
  const scan = await store.scanLegacy();
  let locks = 0;
  const move = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(from).startsWith('.legacy-') && !locks++) {
      throw Object.assign(new Error('file in use'), { code: 'EBUSY' });
    }
    return move(from, to);
  });
  const result = await store.importLegacy([scan.pending[0].token]);
  assert.equal(result.imported, 1);
  assert.equal(locks, 2);
  assert.equal(store.list().length, 1);
  assert.equal(store.select(store.list()[0].id).threadId, old.id);
  assert.equal((await store.scanLegacy()).imported, 0);
});

test('a destination that appears during a Windows lock retry is never replaced', async t => {
  const { open, write } = desktop(t);
  const old = write();
  const store = open();
  const scan = await store.scanLegacy();
  let competing;
  const move = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!competing && path.basename(from).startsWith('.legacy-')) {
      competing = path.join(to, 'events.json');
      fs.mkdirSync(to);
      fs.writeFileSync(competing, 'pre-existing data');
      throw Object.assign(new Error('in use'), { code: 'EPERM' });
    }
    return move(from, to);
  });
  const result = await store.importLegacy([scan.pending[0].token]);
  assert.equal(result.imported, 0);
  assert.equal(result.skipped, 1);
  assert.deepEqual(store.list(), []);
  assert.equal(fs.readFileSync(competing, 'utf8'), 'pre-existing data');
  assert.equal(createHash('sha256').update(fs.readFileSync(old.file)).digest('hex'), old.digest);
});
