'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { createLimiter } = require('./limiter');

class GatewayError extends Error {
  constructor(status, code, userMessage) {
    super(userMessage);
    this.name = 'GatewayError';
    this.status = status;
    this.code = code;
    this.userMessage = userMessage;
  }
}

function httpError(status, detail) {
  let message;
  switch (status) {
    case 401: message = '请先在「网页对话」里登录 SynthOS'; break;
    case 403: message = `余额或套餐权限不足${detail ? `：${detail}` : ''}`; break;
    case 429: message = '请求过于频繁'; break;
    default: message = `SynthOS 请求失败（HTTP ${status}）${detail ? `：${detail}` : ''}`;
  }
  return new GatewayError(status, `HTTP_${status}`, message);
}

function retryDelay(header, attempt) {
  if (header != null && header.trim() !== '') {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  return 1000 * 2 ** attempt;
}

function parseJSONObject(content) {
  if (typeof content !== 'string') throw new SyntaxError('Expected JSON text');
  let start = -1;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < content.length; index++) {
    const char = content[index];
    if (depth === 0) {
      if (char === '{') {
        start = index;
        depth = 1;
      }
      continue;
    }
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') {
      quoted = true;
    } else if (char === '{') {
      depth++;
    } else if (char === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(content.slice(start, index + 1));
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
      }
    }
  }
  throw new SyntaxError('No valid JSON object found');
}

// A model configured with stream_response=true answers with SSE even when stream=false was requested.
function parseEventStream(text) {
  let content = null;
  let usage;
  let model;
  const calls = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch (error) {
      continue;
    }
    if (chunk.error) throw new GatewayError(502, 'STREAM_ERROR', `SynthOS 请求失败：${chunk.error.message || chunk.error}`);
    const choice = chunk.choices?.[0];
    const delta = choice?.delta ?? choice?.message;
    if (typeof delta?.content === 'string') content = (content ?? '') + delta.content;
    for (const [position, part] of (delta?.tool_calls ?? []).entries()) {
      const index = part.index ?? position;
      const call = calls.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (part.id && part.id !== call.id) call.id += part.id;
      if (part.function?.name && part.function.name !== call.function.name) call.function.name += part.function.name;
      call.function.arguments += part.function?.arguments ?? '';
      calls.set(index, call);
    }
    usage = chunk.usage ?? usage;
    model = chunk.model ?? model;
  }
  const message = { content };
  if (calls.size) message.tool_calls = [...calls.keys()].sort((a, b) => a - b).map(index => calls.get(index));
  return { model, usage, choices: [{ message }] };
}

function createGateway({ baseUrl, getToken, fetchImpl = fetch, maxConcurrent = 2, perMinute = 20 }) {
  const base = baseUrl.replace(/\/+$/, '');
  const limiter = createLimiter({ maxConcurrent, perMinute });
  const retryable = new Set([429, 502, 503, 504]);

  async function request(path, { body, signal } = {}) {
    for (let attempt = 0; ; attempt++) {
      const result = await limiter.run(async () => {
        signal?.throwIfAborted();
        const token = await getToken();
        if (!token) throw httpError(401);
        signal?.throwIfAborted();
        const headers = { Authorization: `Bearer ${token}` };
        if (body) headers['Content-Type'] = 'application/json';
        let response;
        try {
          response = await fetchImpl(`${base}${path}`, {
            method: body ? 'POST' : 'GET',
            headers,
            ...(body ? { body: JSON.stringify(body) } : {}),
            signal,
          });
        } catch (error) {
          signal?.throwIfAborted();
          throw new GatewayError(null, 'NETWORK', '无法连接 SynthOS');
        }
        signal?.throwIfAborted();
        let payload;
        try {
          if (!response.ok && typeof response.text === 'function') {
            const text = await response.text();
            try {
              payload = JSON.parse(text);
            } catch (error) {
              payload = { detail: text };
            }
          } else if (/text\/event-stream/i.test(response.headers?.get?.('content-type') || '')) {
            payload = parseEventStream(await response.text());
          } else {
            payload = await response.json();
          }
        } catch (error) {
          signal?.throwIfAborted();
          if (response.ok) throw new GatewayError(response.status, 'INVALID_RESPONSE', 'SynthOS 返回的响应格式不正确');
        }
        if (response.ok) return { payload };
        const detail = payload?.detail ?? payload?.error?.message ?? payload?.error ?? payload?.message;
        return { error: httpError(response.status, typeof detail === 'string' ? detail : detail ? JSON.stringify(detail) : ''),
          retryAfter: response.headers?.get('Retry-After') };
      }, { signal });

      if (!result.error) return result.payload;
      if (attempt >= 3 || !retryable.has(result.error.status)) throw result.error;
      await delay(retryDelay(result.retryAfter, attempt), undefined, { signal });
    }
  }

  async function listModels() {
    const result = await request('/api/models');
    return (result.data ?? []).map(({ id, name }) => ({ id, name: name || id }));
  }

  async function chat({ model, messages, tools = [], signal, maxTokens = 4000 }) {
    const result = await request('/api/chat/completions', {
      body: { model, messages, tools, tool_choice: 'auto', stream: false, max_tokens: maxTokens,
        params: { function_calling: 'native' } },
      signal,
    });
    const response = result?.choices?.[0]?.message;
    if (!response) throw new GatewayError(200, 'INVALID_RESPONSE', 'SynthOS 返回的响应格式不正确');
    const message = { role: 'assistant', content: response.content ?? null };
    if (response.tool_calls?.length) message.tool_calls = response.tool_calls;
    return {
      message,
      usage: {
        prompt_tokens: result.usage?.prompt_tokens ?? 0,
        completion_tokens: result.usage?.completion_tokens ?? 0,
      },
      model: result.model || model,
    };
  }

  async function chatJSON({ model, system, user, maxTokens = 2000, signal }) {
    const messages = [
      { role: 'system', content: `${system}\n请严格返回一个 JSON 对象，不要附加解释或 Markdown 代码块。` },
      { role: 'user', content: user },
    ];
    const usage = { prompt_tokens: 0, completion_tokens: 0 };
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await request('/api/chat/completions', {
        body: { model, messages, stream: false, max_tokens: maxTokens }, signal,
      });
      usage.prompt_tokens += result.usage?.prompt_tokens ?? 0;
      usage.completion_tokens += result.usage?.completion_tokens ?? 0;
      const content = result.choices?.[0]?.message?.content;
      try {
        return { data: parseJSONObject(content), usage, model: result.model || model };
      } catch (error) {
        if (attempt === 1) throw new GatewayError(200, 'INVALID_JSON', '模型未返回有效的 JSON，请重试');
        messages.push({ role: 'assistant', content: typeof content === 'string' ? content : '' });
        messages.push({ role: 'user', content: '请修复上一次回答的 JSON 格式，保留原有字段和内容，只返回一个合法 JSON 对象。' });
      }
    }
  }

  return { listModels, chatJSON, chat, maxConcurrent };
}

module.exports = { createGateway, GatewayError };
