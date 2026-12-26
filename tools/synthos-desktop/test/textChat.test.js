'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { createThreads } = require('../src/main/threads');
const { createProxy } = require('../src/main/proxy');

const frame = data => 'data: ' + JSON.stringify(data) + '\r\n\r\n';
const part = content => frame({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
function reply(res, value = '蓝松47') {
  const bytes = Buffer.from(': heartbeat\r\n\r\n' + part(value) +
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) +
    frame({ choices: [], usage: { prompt_tokens: 1300, completion_tokens: 17, total_tokens: 1317,
      prompt_tokens_details: { cached_tokens: 1100 }, completion_tokens_details: { reasoning_tokens: 10 } } }) +
    'data: [DONE]\r\n\r\n');
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  const split = bytes.indexOf(Buffer.from(value)) + 1;
  res.write(bytes.subarray(0, split));
  setTimeout(() => res.end(bytes.subarray(split)), 10);
}

async function harness(t, handler = reply) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synthos-text-')));
  const calls = [], events = [], sessions = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) });
    if (handler === reply) reply(res);
    else handler(res, calls.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const open = (email = 'chat@example.invalid') => {
    const threads = createThreads({
      root: path.join(root, 'data'), defaultWorkspaceRoot: path.join(root, 'workspace'),
      codexPath: path.join(root, 'no-codex'), skillsHome: root,
      proxyFactory: callbacks => createProxy({ upstream: 'http://127.0.0.1:' + server.address().port + '/v1',
        getAccessToken: async () => 'fixture', ...callbacks }),
      onEvent: e => events.push(e)
    });
    threads.openAccount(email);
    sessions.push(threads);
    return threads;
  };
  const wait = async (turnId, type = 'turn-completed') => {
    for (let n = 0; n < 300; n++) {
      const entry = events.find(e => e.turnId === turnId && e.type === type);
      if (entry) return entry;
      await delay(10);
    }
    throw Error('Missing ' + type);
  };
  t.after(async () => {
    for (const session of sessions) await session.stop();
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  const threads = open();
  const chat = threads.create(null, { textOnly: true });
  return { threads, chat, open, wait, calls, events, root };
}

test('text-only sends just the transcript through the signed-in gateway, including after restart', async t => {
  const { threads, chat, open, wait, calls, events } = await harness(t);
  assert.equal(chat.textOnly, true);
  assert.equal(chat.project, null);
  threads.setEffort('high');
  const { turnId } = await threads.send({ text: '  代号？  ' });
  assert.equal((await wait(turnId)).status, 'completed');
  assert.deepEqual(calls, [{ path: '/v1/chat/completions', auth: 'Bearer fixture', body: {
    model: 'gpt-6.2-sol', reasoning_effort: 'high', stream: true, stream_options: { include_usage: true },
    messages: [{ role: 'user', content: '代号？' }]
  } }]);
  assert.equal(events.find(e => e.type === 'agent-message').text, '蓝松47');
  const usage = events.find(e => e.type === 'usage');
  assert.deepEqual([usage.inputTokens, usage.outputTokens, usage.cachedInputTokens, usage.reasoningOutputTokens], [1300, 17, 1100, 10]);
  assert.ok(!events.some(e => ['command', 'approval', 'file-change'].includes(e.type)));
  await threads.stop();
  const again = open();
  assert.equal(again.ensureDefaultWorkspace().textOnly, true);
  again.setModel('gpt-6.1-terra');
  const next = await again.send({ text: '继续' });
  assert.equal((await wait(next.turnId)).status, 'completed');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.model, 'gpt-6.1-terra');
  assert.equal(calls[1].body.reasoning_effort, 'high');
  assert.deepEqual(calls[1].body.messages, [
    { role: 'user', content: '代号？' }, { role: 'assistant', content: '蓝松47' }, { role: 'user', content: '继续' }
  ]);
  assert.equal(again.select(chat.localId).history.filter(e => e.type === 'agent-message').length, 2);
  assert.ok(!again.newThread().textOnly);
  assert.ok(!open('other@example.invalid').list().length);
});

test('text-only accepts usage aliases but never exposes untrusted metadata or impossible counters', async t => {
  const { threads, wait, events } = await harness(t, (res, n) => {
    const usage = n === 1 ? { input_tokens: 23, output_tokens: 8, input_tokens_details: { cached_tokens: 26 },
      output_tokens_details: { reasoning_tokens: 6 }, secret: 'untrusted' } :
      { input_tokens: 24, prompt_tokens: 31, completion_tokens: 2 };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(part('好') + frame({ choices: [{ delta: {}, finish_reason: 'stop' }], usage }) + 'data: [DONE]\n\n');
  });
  for (const text of ['甲', '乙']) assert.equal((await wait((await threads.send({ text })).turnId)).status, 'completed');
  const stats = events.filter(e => e.type === 'usage');
  assert.equal(stats.length, 1);
  assert.deepEqual([stats[0].inputTokens, stats[0].outputTokens, stats[0].cachedInputTokens, stats[0].reasoningOutputTokens],
    [23, 8, undefined, 6]);
  assert.doesNotMatch(JSON.stringify(events), /untrusted/);
});

test('text-only rejects workspace operations and leaves local commands as text', async t => {
  const { threads, chat, calls, wait, root } = await harness(t);
  assert.throws(() => threads.create(root, { textOnly: true }), /纯对话/);
  await assert.rejects(threads.send({ text: 'read', attachments: ['a.txt'] }), /纯对话/);
  await assert.rejects(threads.importFiles([]), /纯对话/);
  await assert.rejects(threads.runTerminal(chat.localId, 'pwd', true), /纯对话/);
  await assert.rejects(threads.compact(), /纯对话/);
  assert.equal(calls.length, 0);
  for (const text of ['打开 https://example.invalid/', '/review']) {
    const { turnId } = await threads.send({ text });
    assert.equal((await wait(turnId)).status, 'completed');
    assert.equal(calls.at(-1).body.messages.at(-1).content, text);
  }
  assert.deepEqual((await threads.review({})).timeline, []);
});

test('cancelling a streaming answer unlocks the chat and excludes partial output from the next prompt', async t => {
  const { threads, wait, calls, chat } = await harness(t, (res, n) => {
    if (n === 2) return reply(res);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(part('半条消息'));
  });
  const { turnId } = await threads.send({ text: 'abort' });
  assert.equal((await wait(turnId, 'agent-delta')).delta, '半条消息');
  await assert.rejects(threads.send({ text: 'overlap' }));
  assert.equal(threads.state().running, true);
  await threads.interrupt(chat.localId);
  assert.equal((await wait(turnId)).status, 'interrupted');
  assert.equal(threads.state().running, false);
  const next = await threads.send({ text: '重试' });
  assert.equal((await wait(next.turnId)).status, 'completed');
  assert.deepEqual(calls[1].body.messages, [{ role: 'user', content: '重试' }]);
});

for (const [kind, fail, message] of [
  ['dropped stream', res => res.end(part('partial')), /中断|完整/],
  ['quota', res => res.writeHead(403, { 'Content-Type': 'application/json' })
    .end('{"error":{"code":"USAGE_LIMIT_EXCEEDED","message":"private data"}}'), /额度已用完/],
  ['SSE error', res => res.end(frame({ error: { code: 'INSUFFICIENT_BALANCE', message: 'private data' } })), /余额不足/],
  ['arbitrary error code', res => res.end(frame({ error: { code: 'private-opaque-code', message: 'private data' } })), /中断/],
  ['empty', res => res.end('data: [DONE]\n\n'), /空|内容/],
  ['length limit', res => res.end(part('partial') + frame({ choices: [{ delta: {}, finish_reason: 'length' }] })), /长度|截断/]
]) {
  test('text-only reports ' + kind + ' once without replaying or exposing server errors', async t => {
    const { threads, events, wait, calls } = await harness(t, res => {
      res.setHeader('Content-Type', 'text/event-stream');
      fail(res);
    });
    const { turnId } = await threads.send({ text: 'answer once' });
    assert.equal((await wait(turnId)).status, 'failed');
    assert.equal(calls.length, 1);
    const errors = events.filter(e => e.type === 'error');
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, message);
    assert.doesNotMatch(JSON.stringify(events), /private data|private-opaque-code/i);
    assert.ok(!events.some(e => e.type === 'agent-message'));
  });
}
