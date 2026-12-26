'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createProxy } = require('../src/main/proxy');

async function setup(t, handler, { refreshFails = false } = {}) {
  const calls = [], meta = [], refreshOptions = [];
  const upstream = http.createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    calls.push({ auth: req.headers.authorization, url: req.url, body: Buffer.concat(parts).toString(), headers: req.headers });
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
    onResponse: data => meta.push(data) });
  const { port, localKey } = await proxy.start();
  t.after(() => proxy.stop());
  const url = 'http://127.0.0.1:' + port + '/v1/responses?x=1';
  const headers = { authorization: 'Bearer ' + localKey };
  return { calls, meta, refreshOptions, url, headers };
}

test('proxy requires local key, replaces bearer, forwards body and strips hop headers', async t => {
  const { calls, meta, url, headers } = await setup(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close, x-hop', 'x-hop': 'secret' }).end('{}');
  });
  assert.equal((await fetch(url)).status, 401);
  assert.equal(calls.length, 0);
  const res = await fetch(url, { method: 'POST', headers, body: '{"test":true}' });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '{}');
  assert.equal(res.headers.get('x-hop'), null);
  assert.equal(calls[0].auth, 'Bearer initial');
  assert.equal(calls[0].url, '/v1/responses?x=1');
  assert.equal(calls[0].body, '{"test":true}');
  assert.equal(meta[0].status, 200);
});

test('SSE chunk reaches client before upstream finishes', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { url, headers } = await setup(t, async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: first\n\n');
    await gate;
    res.end('data: second\n\n');
  });
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(3000) });
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.equal(Buffer.from(first.value).toString(), 'data: first\n\n');
    release();
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: second\n\n');
    assert.equal((await reader.read()).done, true);
  } finally { release(); }
});

test('proxy refreshes exactly once on invalid desktop token and reports error metadata', async t => {
  const { calls, meta, refreshOptions, url, headers } = await setup(t, (_req, res, count) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('X-Request-Id', 'req-' + count);
    if (count === 1) res.writeHead(401).end('{"error":{"code":"invalid_desktop_token"}}');
    else res.writeHead(403).end('{"error":{"code":"INSUFFICIENT_BALANCE"}}');
  });
  const response = await fetch(url, { headers });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, 'INSUFFICIENT_BALANCE');
  assert.deepEqual(calls.map(call => call.auth), ['Bearer initial', 'Bearer fresh']);
  assert.equal(refreshOptions.filter(options => options.forceRefresh).length, 1);
  assert.equal(meta.at(-1).code, 'INSUFFICIENT_BALANCE');
  assert.equal(meta.at(-1).requestId, 'req-2');
});

test('a second invalid desktop token is returned without a second refresh', async t => {
  const { calls, refreshOptions, url, headers } = await setup(t, (_req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":{"code":"invalid_desktop_token"}}');
  });
  const response = await fetch(url, { headers });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error.code, 'invalid_desktop_token');
  assert.equal(calls.length, 2);
  assert.equal(refreshOptions.filter(options => options.forceRefresh).length, 1);
});


test('refresh failure after invalid desktop token is reported as expired login', async t => {
  const { calls, meta, url, headers } = await setup(t, (_req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":{"code":"invalid_desktop_token"}}');
  }, { refreshFails: true });
  const response = await fetch(url, { headers });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error.code, 'invalid_desktop_token');
  assert.equal(calls.length, 1);
  assert.equal(meta.at(-1).status, 401);
});

test('in-stream gateway failures inside an HTTP 200 SSE are reported as 429 / 403', async t => {
  const failure = code => ':\n\n:\n\nevent: response.failed\ndata: {"type":"response.failed","sequence_number":0,' +
    '"response":{"status":"failed","output":[],"error":{"code":"' + code + '","message":"x"}}}\n\n';
  let current = 'gateway_concurrency_limit';
  const { meta, url, headers } = await setup(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-request-id': 'req-1' });
    // split the event across chunks to exercise buffering
    const body = failure(current);
    res.write(body.slice(0, 40));
    setTimeout(() => res.end(body.slice(40)), 20);
  });
  const text = await (await fetch(url, { method: 'POST', headers, body: '{}' })).text();
  assert.match(text, /gateway_concurrency_limit/);
  assert.deepEqual(meta.map(m => [m.status, m.code]), [[200, undefined], [429, 'gateway_concurrency_limit']]);
  const { mapError } = require('../src/main/work');
  assert.match(mapError({}, meta.at(-1)).message, /同一时间只能执行 1 个请求/);
  current = 'INSUFFICIENT_BALANCE';
  await (await fetch(url, { method: 'POST', headers, body: '{}' })).text();
  assert.deepEqual([meta.at(-1).status, meta.at(-1).code], [403, 'INSUFFICIENT_BALANCE']);
  assert.match(mapError({}, meta.at(-1)).message, /余额不足/);
});

test('SSE inspection ignores nested tool data and recognizes top-level billing failures', async t => {
  const ok = { type: 'response.output_item.done', item: { type: 'error', code: 'USAGE_LIMIT_EXCEEDED' } };
  const failure = { type: 'response.failed', response: { error: { type: 'insufficient_quota' } } };
  const data = [ok, failure].map(event => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join('');
  const { meta, url, headers } = await setup(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(data);
  });
  const res = await fetch(url, { method: 'POST', headers, body: '{}' });
  assert.equal(await res.text(), data);
  assert.deepEqual(meta.map(m => [m.status, m.code]), [[200, undefined], [429, 'INSUFFICIENT_QUOTA']]);
});
