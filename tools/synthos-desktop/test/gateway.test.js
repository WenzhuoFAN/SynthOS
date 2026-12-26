'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createGateway, GatewayError } = require('../src/engine');

function makeGateway(fetchImpl, options = {}) {
  return createGateway({ baseUrl: 'https://synthos.example/', getToken: async () => 'login-token', fetchImpl, ...options });
}

function completion(content, usage = { prompt_tokens: 10, completion_tokens: 5 }) {
  return Response.json({ choices: [{ message: { content } }], usage, model: 'test-model' });
}

const chat = { model: 'test-model', system: 'System', user: 'Paper' };

test('gateway honours Retry-After, uses bearer auth and has no Origin header', async () => {
  const starts = [];
  const gateway = makeGateway(async (url, options) => {
    starts.push(performance.now());
    assert.equal(url, 'https://synthos.example/api/chat/completions');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, 'Bearer login-token');
    assert.ok(!Object.keys(options.headers).some(key => key.toLowerCase() === 'origin'));
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'test-model');
    assert.equal(body.stream, false);
    assert.equal(body.max_tokens, 2000);
    assert.match(body.messages[0].content, /JSON/);
    if (starts.length === 1) return Response.json({ detail: 'busy' }, { status: 429, headers: { 'Retry-After': '0.05' } });
    return completion('```json\n{"title":{"value":"A {title}","page":1}}\n```');
  });
  const result = await gateway.chatJSON(chat);
  assert.equal(starts.length, 2);
  assert.ok(starts[1] - starts[0] >= 45);
  assert.deepEqual(result, { data: { title: { value: 'A {title}', page: 1 } }, usage: { prompt_tokens: 10, completion_tokens: 5 }, model: 'test-model' });
});

test('401 and 403 fail without retries and expose Chinese messages', async () => {
  for (const status of [401, 403]) {
    let calls = 0;
    const gateway = makeGateway(async () => {
      calls++;
      return Response.json({ detail: 'plan limit' }, { status });
    });
    await assert.rejects(gateway.chatJSON(chat), error => {
      assert.ok(error instanceof GatewayError);
      assert.equal(error.status, status);
      if (status === 401) assert.equal(error.userMessage, '请先在「网页对话」里登录 SynthOS');
      else assert.match(error.userMessage, /余额或套餐权限不足.*plan limit/);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('gateway performs one repair request and adds both token usages', async () => {
  const bodies = [];
  const gateway = makeGateway(async (url, { body }) => {
    bodies.push(JSON.parse(body));
    return bodies.length === 1 ? completion('not valid {json}') : completion('解释\n```json\n{"value":"quoted \\"brace }"}\n```', { prompt_tokens: 7, completion_tokens: 4 });
  });
  const result = await gateway.chatJSON({ ...chat, maxTokens: 123 });
  assert.equal(result.data.value, 'quoted "brace }');
  assert.deepEqual(result.usage, { prompt_tokens: 17, completion_tokens: 9 });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].max_tokens, 123);
  assert.equal(bodies[1].messages[2].content, 'not valid {json}');
  assert.match(bodies[1].messages[3].content, /修复/);
});

test('gateway lists models and handles missing token and network errors', async () => {
  const gateway = makeGateway(async (url, options) => {
    assert.equal(url, 'https://synthos.example/api/models');
    assert.equal(options.method, 'GET');
    return Response.json({ data: [{ id: 'a', name: 'Model A' }, { id: 'b' }] });
  });
  assert.deepEqual(await gateway.listModels(), [{ id: 'a', name: 'Model A' }, { id: 'b', name: 'b' }]);
  await assert.rejects(makeGateway(() => assert.fail('unexpected fetch'), { getToken: async () => null }).listModels(), { status: 401 });
  await assert.rejects(makeGateway(async () => { throw new TypeError('offline'); }).listModels(), { userMessage: '无法连接 SynthOS' });
});

test('gateway retries transient statuses at most three times', async () => {
  let calls = 0;
  const gateway = makeGateway(async () => {
    calls++;
    return Response.json({}, { status: 503, headers: { 'Retry-After': '0' } });
  });
  await assert.rejects(gateway.chatJSON(chat), { status: 503 });
  assert.equal(calls, 4);
});

test('gateway preserves plain-text 403 details', async () => {
  const gateway = makeGateway(async () => new Response('membership expired', { status: 403 }));
  await assert.rejects(gateway.chatJSON(chat), { userMessage: '余额或套餐权限不足：membership expired' });
});

test('chatJSON accepts an SSE answer when the model forces streaming', async () => {
  const { createGateway } = require('../src/engine/gateway');
  const sse = [
    'data: {"model":"m","choices":[{"delta":{"content":"{\\"title\\":"}}]}',
    'data: {"choices":[{"delta":{"content":"{\\"value\\":\\"T\\",\\"page\\":1}}"}}]}',
    'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3}}',
    'data: [DONE]', ''
  ].join('\n\n');
  const gateway = createGateway({
    baseUrl: 'https://example.test', getToken: async () => 't',
    fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'text/event-stream; charset=utf-8' }), text: async () => sse }),
  });
  const result = await gateway.chatJSON({ model: 'm', system: 's', user: 'u' });
  assert.deepEqual(result.data, { title: { value: 'T', page: 1 } });
  assert.deepEqual(result.usage, { prompt_tokens: 7, completion_tokens: 3 });
});
