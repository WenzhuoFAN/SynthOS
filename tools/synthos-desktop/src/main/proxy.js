'use strict';

const http = require('node:http');
const https = require('node:https');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { fallbackInfo } = require('./models');
const { billingError } = require('./billingErrors');

const MAX_BODY = 64 * 1024 * 1024;
const ERROR_LIMIT = 64 * 1024;
const HOP_HEADERS = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection'];

function cleanHeaders(headers) {
  const omit = new Set([...HOP_HEADERS, ...String(headers.connection || '').toLowerCase().split(',').map(x => x.trim())]);
  return Object.fromEntries(Object.entries(headers).filter(([key]) => !omit.has(key.toLowerCase())));
}

function errorCode(bytes) {
  try {
    const data = JSON.parse(bytes.toString('utf8'));
    return data.error?.code || data.detail?.code || data.code || data.error?.type;
  } catch { return undefined; }
}

// The gateway reports some failures inside an HTTP 200 SSE stream (e.g. concurrency queue timeouts).
const STREAM_ERROR_STATUS = {
  gateway_concurrency_limit: 429, gateway_queue_full: 429, rate_limit_exceeded: 429, rate_limit_error: 429,
  insufficient_balance: 403, developer_api_not_enabled: 403, invalid_desktop_token: 401
};

async function* watchStream(iterator, onError) {
  let tail = '';
  let failedEvent = false;
  let reported = false;
  for await (const chunk of { [Symbol.asyncIterator]: () => iterator }) {
    if (!reported) {
      const lines = (tail + chunk.toString('utf8')).split(/\r?\n/);
      tail = lines.pop().slice(-ERROR_LIMIT);
      for (const line of lines) {
        if (!line) { failedEvent = false; continue; }
        if (line.startsWith('event:')) {
          failedEvent = /^event:\s*(?:response\.failed|error)\s*$/.test(line);
          continue;
        }
        if (!line.startsWith('data:') || (!failedEvent && !line.includes('"error"'))) continue;
        let data;
        try { data = JSON.parse(line.slice(5)); } catch { continue; }
        if (!failedEvent && data?.type !== 'response.failed' && data?.type !== 'error') continue;
        const error = data?.response?.error || data?.error || data;
        const code = error?.code || error?.type;
        if (typeof code !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(code)) continue;
        const billing = billingError(code);
        onError(STREAM_ERROR_STATUS[code.toLowerCase()] || (billing ? 429 : 502), billing?.code || code);
        reported = true;
        break;
      }
    }
    yield chunk;
  }
}

const BUSY_CODES = new Set(['gateway_concurrency_limit', 'gateway_queue_full']);
// Only retry failures that precede delivery. A dropped socket or gateway timeout
// can arrive after the upstream has accepted (and charged for) the generation.
const BEFORE_CONNECT = new Set(['EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH']);
const MAX_RATE_RETRIES = 4;
const MAX_TRANSIENT_RETRIES = 2;
const RATE_RETRY_BUDGET_MS = 180000;
const MAX_SINGLE_WAIT_MS = 65000;
// Local window is a bit longer than a minute to absorb clock skew and network latency.
const WINDOW_MS = 61000;

const positiveInt = value => (Number.isSafeInteger(value) && value > 0 ? value : 0);

// How long to wait before retrying a transient upstream 429.
// The gateway counts requests per natural (wall clock) minute, so without Retry-After a
// per-minute limit clears at the next minute boundary of the server's clock.
function rateLimitDelay(headers, code, now = Date.now()) {
  const lower = String(code || '').toLowerCase();
  const header = String(headers['retry-after'] ?? '').trim();
  if (header) {
    const seconds = Number(header);
    const at = Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(header);
    if (Number.isFinite(at)) return Math.min(MAX_SINGLE_WAIT_MS, Math.max(1000, at - now));
  }
  if (BUSY_CODES.has(lower)) return 3000;
  const serverNow = Date.parse(headers.date || '');
  const clock = Number.isFinite(serverNow) ? serverNow : now;
  return 60000 - (clock % 60000) + 1500;
}

// Keeps model requests within the plan's concurrency and requests-per-minute limits.
// A rolling window is at least as strict as the gateway's natural-minute counter.
function createGate(getLimits) {
  const started = [];
  const waiters = new Set();
  let active = 0;
  const limits = () => {
    let value = {};
    try { value = getLimits() || {}; } catch {}
    return { concurrency: positiveInt(value.concurrency) || 1, rpm: positiveInt(value.rpm) };
  };
  const wake = () => { for (const waiter of [...waiters]) waiter(); };
  async function acquire(signal, onWait = () => {}) {
    for (;;) {
      if (signal.aborted) throw Object.assign(new Error('client closed'), { aborted: true });
      const { concurrency, rpm } = limits();
      const now = performance.now();
      while (started.length && now - started[0] >= WINDOW_MS) started.shift();
      if (active < concurrency && (!rpm || started.length < rpm)) {
        active++;
        started.push(now);
        let released = false;
        return () => { if (!released) { released = true; active--; wake(); } };
      }
      const delay = active < concurrency ? Math.ceil(started[0] + WINDOW_MS - now) + 50 : null;
      if (delay !== null) onWait(delay);
      await new Promise(resolve => {
        let timer;
        const done = () => {
          clearTimeout(timer);
          waiters.delete(done);
          signal.removeEventListener('abort', done);
          resolve();
        };
        if (delay !== null) timer = setTimeout(done, delay);
        waiters.add(done);
        signal.addEventListener('abort', done, { once: true });
      });
    }
  }
  // A retried request is counted by the gateway too.
  const record = () => { started.push(performance.now()); };
  return { acquire, record };
}

function sleep(ms, signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

function createProxy({ upstream, getAccessToken, onResponse = () => {}, getLimits = () => ({}),
  getTurnBillingError = () => null, gate = createGate(getLimits) }) {
  const base = new URL(upstream);
  const localKey = randomBytes(32).toString('base64url');
  const expected = Buffer.from('Bearer ' + localKey);
  let server;
  let starting;
  const outbound = new Set();

  function fail(res, status, code, message = code) {
    if (!res.headersSent) res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code, message } }));
  }

  // Sends one upstream attempt. Settles exactly once even if the request is destroyed without an error.
  function send(target, method, headers, body, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(Object.assign(new Error('client closed'), { aborted: true }));
      const transport = target.protocol === 'https:' ? https : http;
      let settled = false;
      const outgoing = transport.request(target, { method, headers }, response => { settled = true; resolve(response); });
      const abort = () => outgoing.destroy(Object.assign(new Error('client closed'), { aborted: true }));
      outbound.add(outgoing);
      signal.addEventListener('abort', abort, { once: true });
      outgoing.once('error', error => { if (!settled) { settled = true; reject(error); } });
      outgoing.once('close', () => {
        outbound.delete(outgoing);
        signal.removeEventListener('abort', abort);
        if (!settled) { settled = true; reject(Object.assign(new Error('upstream closed'), { code: 'gateway_unavailable' })); }
      });
      outgoing.end(body);
    });
  }

  async function forward(req, res) {
    const started = Date.now();
    const closed = new AbortController();
    res.once('close', () => closed.abort());
    const provided = Buffer.from(req.headers.authorization || '');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      return fail(res, 401, 'invalid_local_key');
    }
    if (!/^\/v1(?:\/|\?|$)/.test(req.url)) return fail(res, 404, 'invalid_path');
    const relative = req.url.slice(3);
    const target = new URL(base.href.replace(/\/$/, '') + relative);
    if (target.origin !== base.origin || !(target.pathname === base.pathname || target.pathname.startsWith(base.pathname.replace(/\/$/, '') + '/'))) {
      return fail(res, 404, 'invalid_path');
    }
    const report = (status, code, headers = {}) => onResponse({
      ...fallbackInfo(headers),
      path: req.url, status, code, requestId: headers['x-request-id'], ms: Date.now() - started,
      ...(headers['retry-after'] ? { retryAfter: headers['retry-after'] } : {})
    });
    let size = 0;
    const chunks = [];
    if (Number(req.headers['content-length']) > MAX_BODY) { req.resume(); return fail(res, 413, 'request_too_large'); }
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > MAX_BODY) { req.resume(); fail(res, 413, 'request_too_large'); return; }
      chunks.push(chunk);
    }
    // Never forward a body cut short by a client that went away.
    if (closed.signal.aborted || res.closed || !req.complete) return;
    const body = Buffer.concat(chunks);
    const headers = cleanHeaders(req.headers);
    delete headers.host;
    delete headers.authorization;
    delete headers['accept-encoding'];
    headers['accept-encoding'] = 'identity';
    headers['content-length'] = body.length;
    const gated = req.method === 'POST';
    // An SSE error can arrive after we have already forwarded HTTP 200. If
    // Codex reconnects, stop this turn locally before taking another RPM slot.
    const previous = gated && getTurnBillingError();
    if (previous) return fail(res, 400, previous.code, previous.message);
    let token;
    let release = () => {};
    try {
      token = await getAccessToken({});
      if (gated) {
        release = await gate.acquire(closed.signal, waitingMs => onResponse({
          path: req.url, status: 429, code: 'rate_limit_local', ms: Date.now() - started, waitingMs, attempt: 0 }));
      }
      let authRetried = false;
      let rateRetries = 0;
      let transientRetries = 0;
      const deadline = Date.now() + RATE_RETRY_BUDGET_MS;
      const retryAfter = async delay => {
        await sleep(delay, closed.signal);
        if (closed.signal.aborted) return false;
        gate.record();
        return true;
      };
      for (;;) {
        if (closed.signal.aborted) return;
        let response;
        try {
          response = await send(target, req.method, { ...headers, authorization: 'Bearer ' + token }, body, closed.signal);
        } catch (error) {
          if (BEFORE_CONNECT.has(error.code) && !closed.signal.aborted && gated && transientRetries < MAX_TRANSIENT_RETRIES) {
            transientRetries++;
            if (await retryAfter(1000 * transientRetries)) continue;
            return;
          }
          throw error;
        }
        const status = response.statusCode;
        let code;
        let prefix = Buffer.alloc(0);
        // Inspect error bodies before returning headers so authentication can retry.
        // Successful SSE responses are piped immediately.
        const iterator = response[Symbol.asyncIterator]();
        let finished = false;
        if (status >= 400) {
          while (prefix.length < ERROR_LIMIT) {
            const next = await iterator.next();
            if (next.done) { finished = true; break; }
            prefix = Buffer.concat([prefix, next.value]);
          }
          code = errorCode(prefix.subarray(0, ERROR_LIMIT));
          if (closed.signal.aborted) { response.destroy(); return; }
          const billing = gated && billingError(code);
          if (billing) {
            // Codex 0.172 retries 403 as a stream failure. Only the loopback
            // response becomes 400. Keep the gateway status in UI metadata.
            report(status, code, response.headers);
            if (!finished) response.destroy();
            return fail(res, 400, code, billing.message);
          }
          if (status === 429 && gated && rateRetries < MAX_RATE_RETRIES) {
            const delay = rateLimitDelay(response.headers, code);
            if (Date.now() + delay <= deadline) {
              rateRetries++;
              onResponse({ path: req.url, status, code, requestId: response.headers['x-request-id'],
                ms: Date.now() - started, waitingMs: delay, attempt: rateRetries });
              if (!finished) response.destroy();
              if (await retryAfter(delay)) continue;
              return;
            }
          }
          if (!authRetried && status === 401 && code === 'invalid_desktop_token') {
            authRetried = true;
            report(status, code, response.headers);
            if (!finished) response.destroy();
            try {
              token = await getAccessToken({ forceRefresh: true, previousToken: token });
            } catch (error) {
              if (error.code === 'DEVELOPER_API_NOT_ENABLED') throw error;
              throw Object.assign(new Error('登录已过期，请重新登录'), { status: 401, code: 'invalid_desktop_token' });
            }
            continue;
          }
        }
        report(status, code, response.headers);
        res.writeHead(status, cleanHeaders(response.headers));
        res.flushHeaders();
        if (prefix.length) res.write(prefix);
        if (finished) res.end();
        else if (/text\/event-stream/i.test(response.headers['content-type'] || '')) {
          await pipeline(watchStream(iterator, (streamStatus, streamCode) => report(streamStatus, streamCode, response.headers)), res);
        } else await pipeline(iterator, res);
        return;
      }
    } catch (error) {
      if (error?.aborted || closed.signal.aborted || res.destroyed || res.closed) return;
      if (res.headersSent) { res.destroy(); return; }
      const status = error.status || 502;
      const code = error.code || 'gateway_unavailable';
      report(status, code);
      fail(res, status, code);
    } finally {
      release();
    }
  }

  function start() {
    if (starting) return starting;
    if (server) return Promise.resolve({ port: server.address().port, localKey });
    server = http.createServer((req, res) => {
      forward(req, res).catch(() => { if (!res.destroyed) fail(res, 502, 'gateway_unavailable'); });
    });
    starting = new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, localKey }));
    }).finally(() => { starting = null; });
    return starting;
  }

  async function stop() {
    await starting?.catch(() => {});
    if (!server) return;
    const current = server;
    server = null;
    for (const request of outbound) request.destroy();
    current.closeAllConnections();
    await new Promise(resolve => current.close(resolve));
  }

  return { start, stop };
}

module.exports = { createProxy, createGate };
