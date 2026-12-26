'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createProxy } = require('../src/main/proxy');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function setup(t, handler, { refreshFails = false, getLimits } = {}) {
  const calls = [], meta = [], refreshOptions = [];
  const upstream = http.createServer(async (req, res) => {
    const startedAt = Date.now();
    const parts = [];
    for await (const part of req) parts.push(part);
    calls.push({ method: req.method, auth: req.headers.authorization, url: req.url,
      body: Buffer.concat(parts).toString(), headers: req.headers, startedAt });
    handler(req, res, calls.length);
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const proxy = createProxy({ upstream: 'http://127.0.0.1:' + upstream.address().port + '/v1',
    getAccessToken: async options => {
      refreshOptions.push(options);
      if (options.forceRefresh && refreshFails) throw new Error('Refresh unavailable');
      return options.forceRefresh ? 'fresh' : 'initial';
    },
    onResponse: data => meta.push(data),
    ...(getLimits ? { getLimits } : {}) });
  const { port, localKey } = await proxy.start();
  t.after(() => proxy.stop());
  const url = 'http://127.0.0.1:' + port + '/v1/responses?x=1';
  const headers = { authorization: 'Bearer ' + localKey };
  return { calls, meta, refreshOptions, url, headers };
}

test('POST 429 with Retry-After is retried with the same body and reports waiting metadata', async t => {
  const { calls, meta, url, headers } = await setup(t, (_req, res, count) => {
    res.setHeader('Content-Type', 'application/json');
    if (count === 1) {
      res.writeHead(429, { 'Retry-After': '1' }).end('{"error":{"code":"gateway_concurrency_limit"}}');
    } else {
      res.writeHead(200).end('{"ok":true}');
    }
  });
  const res = await fetch(url, { method: 'POST', headers, body: '{"input":"same"}' });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '{"ok":true}');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[0].body, '{"input":"same"}');
  assert.equal(calls[1].body, calls[0].body);
  const waited = meta.filter(m => m.waitingMs !== undefined);
  assert.equal(waited.length, 1);
  assert.equal(waited[0].status, 429);
  assert.equal(waited[0].waitingMs, 1000);
  assert.equal(waited[0].attempt, 1);
  assert.equal(meta.at(-1).status, 200);
});

test('POST 429 api_key_quota_exhausted is returned immediately without retry', async t => {
  const { calls, meta, url, headers } = await setup(t, (_req, res) => {
    res.writeHead(429, { 'Content-Type': 'application/json' }).end('{"error":{"code":"api_key_quota_exhausted"}}');
  });
  const started = Date.now();
  const res = await fetch(url, { method: 'POST', headers, body: '{"x":1}' });
  const elapsed = Date.now() - started;
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'api_key_quota_exhausted');
  assert.equal(calls.length, 1);
  assert.equal(meta.some(m => m.waitingMs !== undefined), false);
  assert.ok(elapsed < 1000, 'expected immediate quota failure, took ' + elapsed + 'ms');
});

test('concurrency gate serializes POST requests when concurrency is 1', async t => {
  const finishedAt = [];
  const { calls, url, headers } = await setup(t, async (_req, res, count) => {
    if (count === 1) await sleep(300);
    finishedAt[count] = Date.now();
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
  }, { getLimits: () => ({ concurrency: 1 }) });
  const responses = await Promise.all([
    fetch(url, { method: 'POST', headers, body: '{}' }),
    fetch(url, { method: 'POST', headers, body: '{}' }),
  ]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    await response.text();
  }
  assert.equal(calls.length, 2);
  assert.ok(calls[1].startedAt >= finishedAt[1],
    'second upstream request started at ' + calls[1].startedAt + ' before first finished at ' + finishedAt[1]);
});

test('concurrency gate admits two POST requests together when concurrency is 2', async t => {
  let firstFinishedAt;
  const { calls, url, headers } = await setup(t, async (_req, res, count) => {
    await sleep(300);
    if (count === 1) firstFinishedAt = Date.now();
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
  }, { getLimits: () => ({ concurrency: 2 }) });
  const responses = await Promise.all([
    fetch(url, { method: 'POST', headers, body: '{}' }),
    fetch(url, { method: 'POST', headers, body: '{}' }),
  ]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    await response.text();
  }
  assert.equal(calls.length, 2);
  const delta = calls[1].startedAt - calls[0].startedAt;
  assert.ok(delta < 200, 'second upstream request started ' + delta + 'ms after the first');
  assert.ok(calls[1].startedAt < firstFinishedAt,
    'second upstream request started at ' + calls[1].startedAt + ' after first finished at ' + firstFinishedAt);
});

test('client abort during rate-limit wait stops retrying', async t => {
  const { calls, url, headers } = await setup(t, (_req, res) => {
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' })
      .end('{"error":{"code":"gateway_concurrency_limit"}}');
  });
  await assert.rejects(fetch(url, { method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(300) }));
  await sleep(1500);
  assert.equal(calls.length, 1);
});

test('GET 429 is not retried and is returned unchanged', async t => {
  const { calls, meta, url, headers } = await setup(t, (_req, res) => {
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' })
      .end('{"error":{"code":"gateway_concurrency_limit"}}');
  });
  const started = Date.now();
  const res = await fetch(url, { headers });
  assert.equal(res.status, 429);
  assert.equal((await res.json()).error.code, 'gateway_concurrency_limit');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(meta.some(m => m.waitingMs !== undefined), false);
  assert.ok(Date.now() - started < 1000);
});

test('mapError explains 429 error codes without an auto-retry promise', () => {
  const { mapError } = require('../src/main/work');
  const concurrency = mapError({}, { status: 429, code: 'gateway_concurrency_limit' });
  assert.match(concurrency.message, /同一时间只能执行 1 个请求/);
  const rate = mapError({}, { status: 429, code: 'rate_limit_exceeded' });
  assert.match(rate.message, /每分钟请求上限/);
  const quota = mapError({}, { status: 429, code: 'api_key_quota_exhausted' });
  assert.match(quota.message, /额度已用完/);
  for (const mapped of [concurrency, rate, quota]) {
    assert.doesNotMatch(mapped.message, /稍后自动重试/);
  }
});

for (const [code, body, message] of [
  ['USAGE_LIMIT_EXCEEDED', { error: { code: 'USAGE_LIMIT_EXCEEDED', type: 'rate_limit_error' } }, /套餐额度已用完/],
  ['INSUFFICIENT_BALANCE', { detail: { code: 'INSUFFICIENT_BALANCE' } }, /余额不足/],
  ['insufficient_quota', { error: { type: 'insufficient_quota' } }, /额度已用完/],
]) {
  test('terminal ' + code + ' is never queued or passed to Codex as a retryable 429', async t => {
    const { calls, meta, url, headers } = await setup(t, (_req, res) => {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60', 'X-Request-Id': 'unit' })
        .end(JSON.stringify(body));
    });
    const started = Date.now();
    const res = await fetch(url, { method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(1800) });
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('Retry-After'), null);
    assert.equal((await res.json()).error.code, code);
    assert.ok(Date.now() - started < 2000);
    assert.equal(calls.length, 1);
    assert.equal(meta.length, 1);
    assert.equal(meta[0].waitingMs, undefined);
    assert.equal(meta[0].requestId, 'unit');
    assert.equal(meta[0].code, code);
    assert.match(require('../src/main/work').mapError({}, meta[0]).message, message);
  });
}

test('Responses and Chat limits, tools and instructions pass through byte-for-byte', async t => {
  const { calls, url, headers } = await setup(t, (_req, res) => res.writeHead(200).end('{}'));
  for (const [endpoint, fields] of [
    ['responses', { input: 'Reply OK.', max_output_tokens: 16 }],
    ['responses', { input: 'Reply OK.', max_output_tokens: 160, instructions: 'Only once',
      tools: [{ type: 'function', name: 'sample', parameters: { type: 'object' } }] }],
    ['chat/completions', { messages: [{ role: 'user', content: 'Reply OK.' }], max_tokens: 160, max_completion_tokens: 160 }],
  ]) {
    const body = JSON.stringify({ model: 'gpt-6.2-sol', ...fields }, null, 2);
    const res = await fetch(url.replace('responses', endpoint), { method: 'POST', headers, body });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(calls.at(-1).body, body);
  }
  assert.equal(calls.length, 3);
});

for (const failure of ['disconnect', 502, 503, 504]) {
  test('a model POST is not replayed after the upstream received it and returned ' + failure, async t => {
    const { calls, url, headers } = await setup(t, (req, res) => {
      if (failure === 'disconnect') return req.socket.destroy();
      res.writeHead(failure, { 'Content-Type': 'application/json' })
        .end('{"error":{"code":"upstream_timeout"}}');
    });
    const res = await fetch(url, { method: 'POST', headers, body: '{"input":"only once"}' });
    await res.text();
    assert.equal(res.status, failure === 'disconnect' ? 502 : failure);
    assert.equal(calls.length, 1);
  });
}
