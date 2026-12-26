'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { createCodexHost, resolveCodexPath, writeCodexConfig } = require('../src/main/codexHost');

const codexPath = resolveCodexPath();

// Windows can still hold a handle to Codex's temporary plugin checkout just
// after the process exits. Only retry filesystem cleanup, never a model call.
function removeCodexFixture(dir) {
  return fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}

test('real Codex 0.172.0 initialize and thread/start without model request', { skip: !existsSync(codexPath), timeout: 60000 }, async t => {
  const dir = await fs.mkdtemp(path.join(__dirname, '.codex-real-'));
  const codexHome = path.join(dir, 'codex');
  const workspace = path.join(dir, 'workspace');
  await fs.mkdir(workspace);
  const tmpdir = path.join(dir, 'tmp');
  await fs.mkdir(tmpdir);
  await writeCodexConfig(codexHome, { port: 12345, model: 'gpt-6.2-sol' });
  const stderr = [];
  const host = createCodexHost({ codexPath, codexHome, env: { HOME: dir, TMPDIR: tmpdir, SYNTHOS_LOCAL_KEY: 'fake-local-key' },
    onStderr: text => stderr.push(text) });
  t.after(async () => { await host.stop(); await removeCodexFixture(dir); });
  try {
    assert.ok(await host.start());
    const result = await host.request('thread/start', { cwd: workspace, model: 'gpt-6.2-sol', modelProvider: 'synthos',
      sandbox: 'workspace-write', approvalPolicy: 'untrusted' });
    assert.ok(result.thread.id);
    assert.equal(result.modelProvider, 'synthos');
    assert.equal(result.approvalPolicy, 'untrusted');
    assert.equal(result.sandbox.type, 'workspaceWrite');
    assert.equal(result.sandbox.networkAccess, false);
    assert.equal(result.sandbox.excludeTmpdirEnvVar, true);
    assert.equal(result.sandbox.excludeSlashTmp, true);
  } catch (error) {
    throw new Error(error.message + '\n' + stderr.join(''), { cause: error });
  }
});

for (const [status, code, expected] of [
  [429, 'USAGE_LIMIT_EXCEEDED', /套餐额度已用完/],
  [403, 'INSUFFICIENT_BALANCE', /余额不足/],
  [403, 'claude_plan_required', /Claude 仅限 Ultra/],
  [200, 'USAGE_LIMIT_EXCEEDED', /套餐额度已用完/],
]) {
  test('bundled Codex stops after one ' + status + ' ' + code + ' and notifies the UI within 2s',
  { skip: !existsSync(codexPath), timeout: 60000 }, async t => {
    const http = require('node:http');
    const { createProxy } = require('../src/main/proxy');
    const { createWork } = require('../src/main/work');
    const dir = await fs.mkdtemp(path.join(__dirname, '.codex-quota-'));
    const workspace = path.join(dir, 'workspace');
    await fs.mkdir(workspace);
    const events = [], requests = [];
    let work, started, timer;
    let finish, deadline;
    const done = new Promise(resolve => { finish = resolve; });
    const timeout = new Promise((_, reject) => { deadline = () => reject(new Error('Codex retried a terminal quota error')); });
    const upstream = http.createServer(async (req, res) => {
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      if (req.method !== 'POST') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"data":[]}');
      const raw = Buffer.concat(parts);
      const body = JSON.parse(raw.toString('utf8'));
      requests.push({ path: req.url, bytes: raw.length,
        developerMessages: body.input.filter(item => item.role === 'developer').length,
        tools: body.tools?.length || 0, instructions: body.instructions?.length || 0 });
      if (!started) {
        started = performance.now();
        timer = setTimeout(deadline, 5000);
      }
      const error = { type: 'rate_limit_error', code, message: 'Limit exceeded' };
      if (status === 200) {
        const failure = { type: 'response.failed', sequence_number: 0, response: { status: 'failed', output: [], error } };
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const data = JSON.stringify(failure).replace('"type":', '"type": ');
        res.write('event: response.failed\ndata: ' + data.slice(0, 22));
        res.end(data.slice(22) + '\n\n');
      } else {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Retry-After': '60' }).end(JSON.stringify({ error }));
      }
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const proxy = createProxy({ upstream: 'http://127.0.0.1:' + upstream.address().port + '/v1',
      getAccessToken: async () => 'fixture', onResponse: meta => work.recordResponse(meta),
      getTurnBillingError: () => work.turnBillingError() });
    let refreshes = 0;
    work = createWork({ codexPath, codexHome: path.join(dir, 'codex'), snapshotRoot: path.join(dir, 'snapshots'),
      env: { HOME: dir, TMPDIR: dir }, proxy,
      onTurnCompleted: () => { refreshes++; },
      onEvent: event => {
        if (event.type === 'error') events.push({ ...event, elapsed: performance.now() - started });
        if (event.type === 'turn-completed') finish(event);
      } });
    t.after(async () => {
      clearTimeout(timer);
      await work.stop();
      await proxy.stop();
      upstream.closeAllConnections();
      upstream.close();
      await removeCodexFixture(dir);
    });
    work.setWorkspace(workspace);
    await work.send({ text: 'Reply OK.' });
    const result = await Promise.race([done, timeout]);
    assert.equal(result.status, 'failed');
    assert.equal(requests.length, 1);
    assert.match(requests[0].path, /^\/v1\/responses/);
    assert.equal(events.length, 1);
    assert.equal(events[0].retrying, false);
    assert.match(events[0].message, expected);
    assert.ok(events[0].elapsed < 2000);
    assert.equal(refreshes, 1);
    assert.equal(work.turnBillingError(), null);
    t.diagnostic(JSON.stringify({ platform: process.platform, status, ...requests[0], attempts: requests.length,
      quotaNoticeMs: Math.round(events[0].elapsed) }));
  });
}

const realOptions = { skip: !existsSync(codexPath), timeout: 45000 };
async function localSession(t, respond, getModels) {
  const http = require('node:http');
  const { createThreads } = require('../src/main/threads');
  const { createProxy, createGate } = require('../src/main/proxy');
  const { createGit } = require('../src/main/git');
  // Codex includes several paths in the request. Keep the context budget
  // independent of the checkout depth and any enclosing project instructions.
  const tempRoot = await fs.realpath(require('node:os').tmpdir());
  const dir = await fs.mkdtemp(path.join(tempRoot, 'synthos-codex-'));
  const requests = [], events = [], instances = [];
  const gate = createGate(() => ({ concurrency: 1 }));
  const upstream = http.createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"data":[]}');
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    requests.push(JSON.parse(Buffer.concat(parts).toString('utf8')));
    const id = requests.length;
    const fixture = respond(id, res);
    if (fixture === false) return;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    let seq = 0;
    const emit = (type, data) => res.write('event: ' + type + '\ndata: ' +
      JSON.stringify({ type, sequence_number: seq++, ...data }) + '\n\n');
    const response = { id: 'resp_' + id, object: 'response', status: 'in_progress', output: [] };
    const item = fixture || { id: 'msg_' + id, type: 'message', role: 'assistant', content: [], status: 'in_progress' };
    emit('response.created', { response });
    emit('response.output_item.added', { item: { ...item, status: 'in_progress' }, output_index: 0 });
    if (item.type === 'message') {
      const text = 'Local test response ' + id;
      emit('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: text });
      item.content.push({ type: 'output_text', text, annotations: [] });
    }
    item.status = 'completed';
    emit('response.output_item.done', { item, output_index: 0 });
    emit('response.completed', { response: { ...response, status: 'completed', output: [item],
      usage: { input_tokens: 30, output_tokens: 7, total_tokens: 37 } } });
    res.end();
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const start = (store = 'data') => {
    const result = createThreads({
      root: path.join(dir, store), defaultWorkspaceRoot: path.join(dir, 'workspace'),
      skillsHome: dir, git: createGit({ root: path.join(dir, 'reviews') }),
      codexPath, getModels, env: { HOME: dir, TMPDIR: dir },
      proxyFactory: callbacks => createProxy({ upstream: 'http://127.0.0.1:' + upstream.address().port + '/v1',
        getAccessToken: async () => 'fixture', gate, ...callbacks }),
      onTurnCompleted: () => events.push({ type: 'refresh' }),
      onEvent: e => events.push(e)
    });
    result.openAccount('local@example.invalid');
    instances.push(result);
    return result;
  };
  const wait = async (type, id, from = 0) => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const event = events.slice(from).find(e => e.type === type && (!id || id === e.localId));
      if (event) return event;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.fail('No ' + type + ' event. Received ' + events.map(e => e.type).join(', '));
  };
  t.after(async () => {
    await Promise.all(instances.map(app => app.stop()));
    upstream.closeAllConnections();
    upstream.close();
    await removeCodexFixture(dir);
  });
  return { start, wait, requests, events, dir };
}

test('bundled Codex continues an imported 0.3.x rollout in its own home without changing the source', realOptions, async t => {
  const { start, wait, requests, dir } = await localSession(t, () => {});
  const seed = start('seed');
  const first = seed.ensureDefaultWorkspace();
  await seed.send({ text: 'First message in the previous version' });
  await wait('turn-completed', first.id);
  const { threadId } = seed.state();
  await seed.stop();
  // Keep only the rollout, in the layout used by all 0.3.x desktop versions.
  const [account] = await fs.readdir(path.join(dir, 'seed'));
  const sessions = path.join(dir, 'codex', 'sessions');
  await fs.cp(path.join(dir, 'seed', account, first.id, 'codex', 'sessions'), sessions, { recursive: true });
  const file = (await fs.readdir(sessions, { recursive: true })).find(name => name.endsWith(threadId + '.jsonl'));
  const before = await fs.readFile(path.join(sessions, file));
  const store = start();
  const scan = await store.scanLegacy();
  assert.equal(scan.pending.length, 1);
  assert.equal(scan.pending[0].project, null);
  await store.importLegacy([scan.pending[0].token]);
  const imported = store.select(store.list()[0].id);
  assert.equal(imported.threadId, threadId);
  assert.equal(imported.history.filter(e => e.type === 'agent-message').length, 1);
  await store.send({ text: 'Continue the imported history' });
  assert.equal((await wait('turn-completed', imported.id)).status, 'completed');
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1].input), /First message in the previous version/);
  assert.match(JSON.stringify(requests[1].input), /Local test response 1/);
  await store.stop();
  assert.deepEqual(await fs.readFile(path.join(sessions, file)), before);
  const again = start();
  assert.deepEqual(await again.scanLegacy(), { pending: [], imported: 0, skipped: 0 });
  assert.equal(again.select(imported.id).history.filter(e => e.type === 'turn-started').length, 2);
});

test('bundled Codex reopens the same local thread with its history, skill and reasoning effort', realOptions, async t => {
  let noticeAt = 0;
  const { start, wait, requests, events } = await localSession(t, (id, res) => {
    if (id <= 2) return;
    noticeAt ||= performance.now();
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' })
      .end(JSON.stringify({ error: { code: 'USAGE_LIMIT_EXCEEDED', message: 'Limit exceeded' } }));
    return false;
  });
  let threads = start();
  const ask = async text => {
    const from = events.length;
    await threads.send({ text });
    assert.equal((await wait('turn-completed', localId, from)).status, 'completed');
  };
  const { localId, workspace } = threads.ensureDefaultWorkspace();
  await threads.skills().create(workspace, { scope: 'user', name: 'sample', body: 'Specific skill text.' });
  threads.setEffort('high');
  await ask('/sample First local prompt');
  assert.match(JSON.stringify(requests[0].input), /Specific skill text/);
  assert.equal(requests[0].reasoning?.effort, 'high');
  const { threadId } = threads.state();
  await threads.stop();
  threads = start();
  assert.equal(threads.ensureDefaultWorkspace().localId, localId);
  await ask('Follow up in this conversation');
  assert.equal(threads.state().threadId, threadId);
  assert.match(JSON.stringify(requests[1].input), /Local test response 1/);
  assert.match(JSON.stringify(requests[1].input), /Follow up in this conversation/);
  assert.equal(requests[1].reasoning?.effort, 'high');
  assert.equal(events.filter(e => e.type === 'refresh').length, 2);
  await assert.rejects(threads.compact(), /套餐额度已用完/);
  assert.equal(requests.length, 3);
  assert.ok(noticeAt && performance.now() - noticeAt < 2000);
  assert.equal(threads.state().running, false);
  assert.equal(threads.busyAt(workspace), false);
  assert.equal(events.filter(e => e.type === 'refresh').length, 3);
});

test('real Codex pauses local patches in ask mode and a deletion in risk-only mode', realOptions, async t => {
  const { start, wait, events } = await localSession(t, id => {
    if (id === 1 || id === 3) {
      const edit = id === 1 ? '*** Add File: checks.txt\n+sample text' : '*** Delete File: keep.txt';
      return { type: 'custom_tool_call', id: 'ct_' + id, call_id: 'call_' + id, name: 'apply_patch',
        input: '*** Begin Patch\n' + edit + '\n*** End Patch\n' };
    }
  });
  const threads = start();
  const { localId, workspace } = threads.ensureDefaultWorkspace();
  await fs.writeFile(path.join(workspace, 'keep.txt'), 'keep me\n');
  for (const mode of ['ask', 'auto']) {
    const offset = events.length;
    threads.setPermissionMode(mode);
    await threads.send({ text: 'Respond with a single file change.' });
    const approval = await wait('approval', localId, offset);
    assert.equal(approval.kind, 'file');
    assert.equal(approval.danger, mode === 'auto');
    threads.approve({ localId, requestId: approval.requestId, decision: 'decline' });
    assert.equal((await wait('turn-completed', localId, offset)).status, 'completed');
    assert.deepEqual(await fs.readdir(workspace), ['keep.txt']);
    assert.equal(await fs.readFile(path.join(workspace, 'keep.txt'), 'utf8'), 'keep me\n');
  }
});

test('stopping a streaming Codex thread releases the plan slot for another workspace', realOptions, async t => {
  let firstStarted;
  const firstRequest = new Promise(resolve => { firstStarted = resolve; });
  const { start, wait, requests } = await localSession(t, (id, res) => {
    if (id !== 1) return;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(': keepalive\n\n');
    firstStarted();
    return false;
  });
  const threads = start();
  const first = threads.ensureDefaultWorkspace();
  await threads.send({ text: 'Hold this response.' });
  await firstRequest;
  const second = threads.newThread();
  await threads.send({ text: 'Second workspace.' });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(requests.length, 1);
  await threads.interrupt(first.localId);
  assert.equal((await wait('turn-completed', first.localId)).status, 'interrupted');
  assert.equal((await wait('turn-completed', second.localId)).status, 'completed');
  assert.equal(requests.length, 2);
  assert.equal(threads.busyAt(first.workspace), false);
  assert.equal(threads.busyAt(second.workspace), false);
});

// Inspect the actual serialized CLI payload without consuming a Claude call.
test('Claude starts and resumes within the gateway context, retains AGENTS.md and reports a GPT fallback',
  realOptions, async t => {
    const { MODELS } = require('../src/main/policy');
    const model = 'claude-fixture';
    const { start, wait, requests, events } = await localSession(t, (n, res) => {
      if (n === 2) {
        res.setHeader('x-synthos-claude-fallback', 'annual_window');
        res.setHeader('x-synthos-claude-effective-model', MODELS[0]);
      }
    }, () => [...MODELS, model]);
    let threads = start();
    const { workspace, localId } = threads.ensureDefaultWorkspace();
    await fs.writeFile(path.join(workspace, 'AGENTS.md'), 'Remember SYNTHOS_PROJECT_RULE.');
    const turn = async text => {
      const from = events.length;
      await threads.send({ text });
      assert.equal((await wait('turn-completed', localId, from)).status, 'completed');
    };
    threads.setModel(model);
    await turn('First turn, reply OK.');
    await threads.stop();
    threads = start();
    assert.equal(threads.state().model, model);
    await turn('Second turn, reply OK.');
    assert.equal(requests.length, 2);
    for (const body of requests) {
      assert.equal(body.model, model);
      const bytes = Buffer.byteLength(JSON.stringify(body));
      console.log('Claude fixture request:', bytes, 'bytes,', body.input.length, 'history items');
      assert.ok(bytes + 256 + 128 <= 12000 && body.input.length <= 8);
      assert.ok(body.tools.some(tool => tool.name === 'exec_command'));
      assert.match(JSON.stringify(body.input), /SYNTHOS_PROJECT_RULE/);
      assert.match(JSON.stringify(body.input), /First turn/);
      assert.equal(body.previous_response_id, undefined);
    }
    assert.match(JSON.stringify(requests[1].input), /Second turn/);
    assert.deepEqual(events.filter(e => e.type === 'model-fallback').map(e => e.effectiveModel), [MODELS[0]]);
    threads.setModel(MODELS[0]);
    await turn('Switch back to GPT.');
    assert.equal(requests[2].model, MODELS[0]);
    assert.match(JSON.stringify(requests[2].input), /First turn/);
  });

test('bundled Codex does not resend a model call after an interrupted reply', realOptions, async t => {
  const { start, wait, requests } = await localSession(t, (id, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","status":"in_progress","output":[]}}\n\n');
    res.end('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_1","delta":"partial"}\n\n');
    return false;
  });
  const threads = start();
  const { localId } = threads.ensureDefaultWorkspace();
  await threads.send({ text: 'One reply only' });
  assert.equal((await wait('turn-completed', localId)).status, 'failed');
  assert.equal(requests.length, 1);
});

test('bundled Codex does not multiply proxy attempts after an ambiguous timeout', realOptions, async t => {
  const { start, wait, requests, events } = await localSession(t, (id, res) => {
    res.writeHead(504, { 'Content-Type': 'application/json' })
      .end('{"error":{"code":"upstream_timeout","message":"Timed out"}}');
    return false;
  });
  const threads = start();
  const { localId } = threads.ensureDefaultWorkspace();
  await threads.send({ text: 'One request only' });
  assert.equal((await wait('turn-completed', localId)).status, 'failed');
  assert.equal(requests.length, 1);
  assert.equal(events.filter(e => e.type === 'error' && !e.retrying).length, 1);
});
