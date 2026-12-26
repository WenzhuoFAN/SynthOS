'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { registerIpcHandlers } = require('../src/main/ipc');

function harness(overrides = {}, dialog = {}) {
  const uiUrl = 'file:///synthos/index.html';
  const senderFrame = { url: uiUrl };
  const sender = { mainFrame: senderFrame };
  const actions = [];
  const handlers = new Map();
  let loggedIn = false;
  const deps = {
    getWindow: () => ({ webContents: sender }), uiUrl,
    auth: { state: () => ({ loggedIn, email: 'user@example.invalid' }) },
    work: {
      openAccount: name => actions.push(['account', name]),
      ensureDefaultWorkspace: () => ({ localId: 'local' }),
      state: () => ({}), list: () => [],
      scanLegacy: () => actions.push(['scan']),
      importLegacy: tokens => actions.push(['claim', tokens]),
      send: (input, id) => actions.push(['send', id, input.text]),
      runTerminal: (id, text, confirmed) => actions.push(['terminal', id, text, confirmed]),
      change: input => actions.push(['git', input]),
      automations: () => ({ create: job => actions.push(['scheduled', job]) })
    },
    projects: { find: path => path === 'project' ? { path } : null, list: () => [] },
    ...overrides
  };
  registerIpcHandlers(deps, { ipcMain: { handle: (method, handler) => handlers.set(method, handler) }, dialog });
  const call = (name, ...args) => handlers.get('synthos:' + name)({ sender, senderFrame }, ...args);
  return { call, handlers, actions, sender, senderFrame, login: () => { loggedIn = true; } };
}

test('privileged desktop actions require the trusted main frame and an authenticated account', async () => {
  const { call, handlers, actions, sender, senderFrame, login } = harness();
  for (const method of ['runTerminal', 'gitChange', 'createThread', 'send', 'chooseFolder', 'createSkill',
    'createAutomation', 'threadAction', 'openIn', 'setPermissionMode', 'review', 'updateSettings', 'scanLegacy', 'importLegacy',
    'getResearch', 'addPapers', 'clearPapers', 'extractPapers', 'searchLiterature', 'exportResearch', 'revealResearch',
    'openLiterature', 'cancelResearch', 'getPaperPage', 'revealPaper', 'dropPapers', 'openMessageLink', 'getWebHistory', 'openWebChat']) {
    const response = await call(method, {});
    assert.equal(response.error.code, 'INVALID_DESKTOP_TOKEN', method);
  }
  login();
  const send = handlers.get('synthos:send');
  for (const event of [{ sender, senderFrame: { ...senderFrame } }, { sender, senderFrame: { url: 'about:blank' } },
    { sender: { mainFrame: senderFrame }, senderFrame }]) {
    assert.match((await send(event, { localId: 'x', text: 'ignored' })).error.message, /来源/);
  }
  assert.deepEqual(actions, []);
  assert.deepEqual(await call('getWorkState'), { ok: true, value: { localId: 'local' } });
  assert.deepEqual(actions, [['account', 'user@example.invalid']]);
  await call('send', { localId: 'thread-a', text: 'one' });
  await call('runTerminal', 'thread-b', 'pwd', 'true');
  assert.deepEqual(actions.filter(row => row[0] !== 'account'),
    [['send', 'thread-a', 'one'], ['terminal', 'thread-b', 'pwd', false]]);
});

test('text chat has a dedicated authenticated entry point without project or file privileges', async () => {
  const { call, login } = harness({
    work: { openAccount() {}, state: () => ({ textOnly: true }), create: (project, opts) => ({ project, ...opts }) }
  });
  const request = { mode: 'chat', project: null };
  assert.equal((await call('createThread', request)).ok, false);
  login();
  assert.deepEqual((await call('createThread', request)).value, { project: null, textOnly: true });
  assert.equal((await call('createThread', { ...request, project: 'project' })).ok, false);
  assert.deepEqual((await call('repoInfo')).value, { git: false });
  assert.match((await call('searchFiles', 'secret')).error.message, /纯对话/);
});

test('legacy selection uses the authenticated account and accepts only the selection list from IPC', async () => {
  const { call, login, actions } = harness();
  login();
  await call('scanLegacy', '/outside');
  await call('importLegacy', ['choice'], 'another@example.invalid');
  assert.deepEqual(actions, [['account', 'user@example.invalid'], ['scan'],
    ['account', 'user@example.invalid'], ['claim', ['choice']]]);
});

test('reselecting a missing legacy project removes read-only mode immediately after explicit selection', async () => {
  let known = false;
  const state = () => ({ localId: 'legacy', project: __dirname, workspace: __dirname, readOnly: !known });
  const { call, login } = harness({
    projects: { list: () => [], touch: folder => { known = folder === __dirname; } },
    work: { openAccount() {}, state, list: () => [], setWorkspace: () => ({ ...state(), history: ['message'] }) },
    git: { info: () => ({ git: true }) }
  }, { showOpenDialog: () => ({ filePaths: [__dirname] }) });
  login();
  assert.equal((await call('repoInfo')).value.git, false);
  assert.equal((await call('openIn', 'folder')).ok, false);
  assert.equal((await call('searchFiles', '')).ok, false);
  const selected = await call('pickWorkspace');
  assert.deepEqual(selected.value.history, ['message']);
  assert.equal(selected.value.readOnly, false);
});

test('project actions never accept an arbitrary directory passed by the renderer', async () => {
  const { call, login, actions } = harness();
  login();
  for (const method of ['createThread', 'createAutomation']) {
    const result = await call(method, { project: 'other', mode: 'worktree' });
    assert.equal(result.ok, false);
    assert.match(result.error.message, /项目不在列表/);
  }
  assert.match((await call('openIn', 'folder', 'other')).error.message, /项目不在列表/);
  assert.ok(actions.every(row => row[0] === 'account'));
});

test('research actions require native path selection, consent for model and browser, and a current login', async () => {
  const actions = [];
  let allow = false, epoch = 1;
  const research = {
    bind: email => assert.equal(email, 'user@example.invalid'),
    revision: () => epoch, state: () => ({}), add: value => actions.push(value),
    destination: () => 'https://doi.org/10.1234/test',
    extract: async (_, confirm) => confirm({ count: 2, chars: 13400, model: 'test', labels: ['方法'], truncated: 0 }),
    save: (ids, output) => actions.push({ ids, output })
  };
  const { call, login } = harness({ research, openBrowser: async link => actions.push(link) }, {
    showOpenDialog: () => ({ filePaths: ['/picked-by-user'] }),
    showMessageBox: (_, options) => { assert.equal(options.cancelId, 1); return { response: allow ? 0 : 1 }; },
    showSaveDialog: () => ({ filePath: '/chosen-by-user.xlsx' })
  });
  login();
  assert.equal((await call('addPapers', { source: '/arbitrary' })).ok, false);
  await call('addPapers', { source: 'folder', folder: '/untrusted' });
  assert.deepEqual(actions, [{ folder: '/picked-by-user' }]);
  assert.equal((await call('extractPapers', { confirmed: true })).value, false);
  await call('openLiterature', { kind: 'url', href: 'https://untrusted.invalid' });
  assert.equal(actions.length, 1);
  allow = true;
  assert.equal((await call('extractPapers', {})).value, true);
  await call('openLiterature', { kind: 'url', href: 'https://untrusted.invalid' });
  assert.equal(actions.at(-1), 'https://doi.org/10.1234/test');
  await call('exportResearch', { papers: ['id'] }, '/other.xlsx');
  assert.deepEqual(actions.at(-1), { ids: { papers: ['id'] }, output: '/chosen-by-user.xlsx' });
  const stale = harness({ research }, { showOpenDialog: () => { epoch++; return { filePaths: ['/must-not-import'] }; } });
  stale.login();
  assert.match((await stale.call('addPapers', { source: 'folder' })).error.message, /结束|变化/);
  assert.equal(actions.length, 3);
});

test('only dropped PDFs or one folder with native confirmation can reach paper processing', async () => {
  const calls = [];
  let approve = false;
  const research = { bind() {}, state: () => ({}), revision: () => 1, add: value => calls.push(value) };
  const { call, login } = harness({ research }, { showMessageBox: () => ({ response: approve ? 0 : 1 }) });
  login();
  for (const paths of [[], ['../untrusted.pdf'], [__filename], [__dirname, __dirname], ['fake.txt']]) {
    assert.equal((await call('dropPapers', paths)).ok, false);
  }
  await call('dropPapers', [__dirname]);
  assert.deepEqual(calls, []);
  approve = true;
  await call('dropPapers', [__dirname]);
  assert.deepEqual(calls, [{ folder: __dirname }]);
});

test('assistant links require a saved message, valid public HTTPS destination and fresh native confirmation', async () => {
  const calls = [];
  let consent = false;
  const href = 'https://articles.example.invalid/path?q=water';
  const { call, login } = harness({ research: { bind() {}, revision: () => 1 },
    work: { openAccount() {}, hasMessageLink: (id, turn, item, raw) => id === 'thread' && turn === 'turn' && item === 'item' && raw === href },
    openBrowser: url => calls.push(url)
  }, { showMessageBox: async (_, options) => {
    assert.equal(options.defaultId, 1);
    assert.ok(options.detail.includes(href));
    return { response: consent ? 0 : 1 };
  } });
  login();
  const args = { localId: 'thread', turnId: 'turn', itemId: 'item', href };
  assert.equal((await call('openMessageLink', args)).value, false);
  assert.deepEqual(calls, []);
  consent = true;
  for (const patch of [{ href: 'file:///secret' }, { href: 'http://localhost' }, { href: 'https://other.invalid' },
    { itemId: 'missing' }, { localId: 'other' }]) assert.equal((await call('openMessageLink', { ...args, ...patch })).ok, false);
  assert.equal((await call('openMessageLink', args)).value, true);
  assert.deepEqual(calls, [href]);
});

test('web history requests stay on SynthOS and return only display data with the current account', async () => {
  const requests = [], urls = [];
  const id = '269f64ba-71df-4e03-9dd3-98bdec706900';
  const auth = {
    state: () => ({ loggedIn: true, email: 'a@example.test' }),
    getAccessToken: async ({ forceRefresh, previousToken }) => {
      if (forceRefresh) { assert.equal(previousToken, 'old'); return 'new'; }
      return 'old';
    }
  };
  const { call } = harness({ auth, baseUrl: 'https://example.test', openBrowser: url => urls.push(url),
    historyFetch: async (url, opts) => {
      const data = JSON.parse(opts.body);
      requests.push([url.href, opts.method, opts.redirect, opts.headers.Authorization, data]);
      if (requests.length === 1) return Response.json({}, { status: 401 });
      if (data.id) return Response.json({ id, title: '网页标题', private: 'redact', before: 1,
        messages: [{ role: 'user', text: '原文', files: ['redact'], attachments: true },
          { role: 'assistant', text: '回答', secret: 'redact' }] });
      return Response.json({ items: [{ id, title: '网页标题', updatedAt: 1987235000000, pinned: true, secret: 'redact' }], next: null });
    }
  });
  const query = { query: '网页', archived: true, offset: 0 };
  const result = await call('getWebHistory', { ...query, user_id: 'redact', url: 'https://other.test' });
  assert.deepEqual(result, { ok: true, value: { items: [{ id, title: '网页标题', updatedAt: 1987235000000, pinned: true }], next: null } });
  assert.deepEqual(requests, ['old', 'new'].map(token => ['https://example.test/api/v1/synthos/desktop/history',
    'POST', 'error', 'Bearer ' + token, query]));
  assert.equal((await call('openWebChat', id)).ok, false);
  const detail = await call('getWebHistory', { id });
  assert.deepEqual(detail.value.messages.map(m => [m.role, m.text]), [['user', '原文'], ['assistant', '回答']]);
  assert.equal(detail.value.messages[0].attachments, true);
  assert.equal(detail.value.before, 1);
  assert.equal(JSON.stringify(detail).includes('redact'), false);
  assert.equal((await call('openWebChat', id)).ok, true);
  assert.deepEqual(urls, ['https://example.test/c/' + id]);
  for (const bad of ['../bad', 'foo#redirect', 'https://not.test', '', null]) {
    assert.equal((await call('getWebHistory', { id: bad })).ok, false);
    assert.equal((await call('openWebChat', bad)).ok, false);
  }
  assert.equal(requests.length, 3);
  assert.equal(urls.length, 1);
});

test('web history discards late results across logout even when the same account signs in again', async () => {
  const events = new (require('node:events').EventEmitter)();
  const user = { loggedIn: true, email: 'a@example.test' };
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  const { call } = harness({ auth: { state: () => user, getAccessToken: async () => 'fixture', on: events.on.bind(events) },
    baseUrl: 'https://example.test', historyFetch: async () => { started.resolve(); return pending.promise; } });
  const reading = call('getWebHistory', { id: 'chat' });
  await started.promise;
  events.emit('change', { loggedIn: false, email: null });
  events.emit('change', user);
  pending.resolve(Response.json({ id: 'chat', title: 'old private', messages: [], before: null }));
  const result = await reading;
  assert.equal(result.ok, false);
  assert.ok(!JSON.stringify(result).includes('old private'));
  assert.equal((await call('openWebChat', 'chat')).ok, false);
});

test('account changes, server errors and malformed history are not misreported as an empty account', async () => {
  const queue = [Response.json({ error: { code: 'account_changed' } }, { status: 403 }),
    Response.json({ detail: 'private server detail' }, { status: 503 }), Response.json({ items: [{ id: 'bad/path' }] }),
    Response.json({ items: [], next: null })];
  const { call } = harness({ auth: { state: () => ({ loggedIn: true, email: 'a@example.test' }), getAccessToken: async () => 'fixture' },
    baseUrl: 'https://example.test', historyFetch: async () => queue.shift() });
  for (let i = 0; i < 3; i++) {
    const result = await call('getWebHistory');
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.error.message, /private/);
  }
  assert.deepEqual(await call('getWebHistory'), { ok: true, value: { items: [], next: null } });
});
