'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createProxy, createGate } = require('../src/main/proxy');
const { createPaperModel } = require('../src/main/paperModel');
const { extractionColumns } = require('../src/engine/papers');

const input = { model: 'gpt-6.2-sol', columns: extractionColumns(['year', 'method']),
  pages: [{ page: 1, text: 'Study of landscape using field observations' }, { page: 8, text: 'Conclusions' }] };

async function fixture(t, respond, onWait) {
  const calls = [];
  const gate = createGate(() => ({ concurrency: 1, rpm: 20 }));
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks)), auth: req.headers.authorization });
    respond(res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const model = createPaperModel({ onWait, proxyFactory: callbacks => createProxy({ ...callbacks, gate,
    upstream: 'http://127.0.0.1:' + server.address().port + '/v1', getAccessToken: async () => 'local-test' }) });
  t.after(async () => { await model.close(); server.closeAllConnections(); server.close(); });
  return { calls, model, gate };
}

test('research uses the desktop Responses proxy without tools or extra chat context and restores streamed page references', async t => {
  const { calls, model } = await fixture(t, res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const delta of ['{"method":{"value":"实地调查","page":1}', ',"year":{"value":2018,"page":6}}']) {
      res.write('data: ' + JSON.stringify({ type: 'response.output_text.delta', delta }) + '\n\n');
    }
    res.end('data: {"type":"response.completed","response":{"usage":{"input_tokens":87,"output_tokens":24}}}\n\ndata: [DONE]\n\n');
  });
  const result = await model.extract(input);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/v1/responses');
  assert.equal(calls[0].auth, 'Bearer local-test');
  assert.equal(calls[0].body.store, false);
  assert.deepEqual(calls[0].body.tools, []);
  assert.equal(calls[0].body.model, input.model);
  assert.match(calls[0].body.instructions, /method/);
  assert.match(calls[0].body.input[0].content[0].text, /\[第8页\]\nConclusions/);
  assert.equal(result.fields.method.value, '实地调查');
  assert.equal(result.fields.year, undefined);
  assert.equal(result.usage.input_tokens, 87);
});

test('JSON response exposes effective billing model and missing citations never appear as verified values', async t => {
  const { model } = await fixture(t, res => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'x-synthos-claude-fallback': 'context_limit', 'x-synthos-claude-effective-model': 'gpt-6.2-sol' });
    res.end(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: '{"year":{"value":"2024","page":1},"method":{"value":"test"}}' }] }] }));
  });
  const result = await model.extract({ ...input, model: 'claude-example' });
  assert.equal(result.fields.year.value, '2024');
  assert.equal(result.fields.method, undefined);
  assert.equal(result.model, 'gpt-6.2-sol');
});

test('permanent billing failures stop research without reconnecting or leaking a gate slot', async t => {
  for (const [status, code, message] of [[429, 'USAGE_LIMIT_EXCEEDED', /额度已用完/], [403, 'insufficient_balance', /余额不足/], [200, 'INSUFFICIENT_BALANCE', /余额不足/]]) {
    const { model, calls, gate } = await fixture(t, res => {
      const error = { code, message: 'private detail' };
      res.writeHead(status, { 'Content-Type': status === 200 ? 'text/event-stream' : 'application/json' });
      res.end(status === 200 ? 'data: ' + JSON.stringify({ type: 'response.failed', response: { error } }) + '\n\n' : JSON.stringify({ error }));
    });
    await assert.rejects(model.extract(input), message);
    assert.equal(calls.length, 1);
    const release = await gate.acquire(AbortSignal.timeout(1500));
    release();
  }
});

test('a terminal billing event stops an unfinished SSE response immediately and releases the shared plan slot', async t => {
  const { model, calls, gate } = await fixture(t, res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"type":"response.failed","response":{"error":{"code":"USAGE_LIMIT_EXCEEDED"}}}\n\n');
    // No EOF. Waiting for the server to close this socket must not block local work.
  });
  await assert.rejects(model.extract({ ...input, signal: AbortSignal.timeout(1800) }), /额度已用完/);
  const release = await gate.acquire(AbortSignal.timeout(1500));
  release();
  assert.equal(calls.length, 1);
});

test('stopping a temporary minute wait interrupts the queue and does not dispatch a follow-up request', async t => {
  const stop = new AbortController();
  const { model, calls, gate } = await fixture(t, res => {
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '45' });
    res.end('{"error":{"code":"rate_limit_exceeded"}}');
  }, ms => { if (ms === 45000) stop.abort(); });
  await assert.rejects(model.extract({ ...input, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2000)]) }), { name: 'AbortError' });
  const release = await gate.acquire(AbortSignal.timeout(1500));
  release();
  assert.equal(calls.length, 1);
});

test('paper responses with partial streams or invalid JSON fail without guessing or charging for a second try', async t => {
  for (const body of ['data: {"type":"response.output_text.delta","delta":"{}"}\n\n', 'data: {"type":"response.completed","response":{"output_text":"not JSON"}}\n\n']) {
    const { calls, model } = await fixture(t, res => res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(body));
    await assert.rejects(model.extract(input), /格式|中断|完整/);
    assert.equal(calls.length, 1);
  }
});
