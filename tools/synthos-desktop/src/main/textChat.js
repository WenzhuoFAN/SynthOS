'use strict';

const { randomUUID } = require('node:crypto');
const { mapError } = require('./work');
const { billingError } = require('./billingErrors');
const { EFFORTS, MODELS } = require('./policy');

// Build the next prompt from committed pairs only. The visible log can also
// contain partial replies, interrupted turns and local status messages.
function transcript(events) {
  const messages = [];
  let start, answer;
  for (const event of events) {
    if (event.type === 'turn-started') {
      start = event.localAction ? null : event;
      answer = null;
    } else if (start && event.turnId === start.turnId) {
      if (event.type === 'agent-message') answer = event.text;
      if (event.type === 'turn-completed') {
        if (event.status === 'completed' && start.text && answer) {
          messages.push({ role: 'user', content: start.text }, { role: 'assistant', content: answer });
        }
        start = null;
      }
    }
  }
  return messages;
}

const count = value => Number.isSafeInteger(value) && value >= 0;
function counter(first, second) {
  if (first != null && second != null && first !== second) return;
  const value = first ?? second;
  if (count(value)) return value;
}
function readUsage(usage) {
  if (!usage || usage.incomplete) return;
  const inputTokens = counter(usage.prompt_tokens, usage.input_tokens);
  const outputTokens = counter(usage.completion_tokens, usage.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return;
  const result = { inputTokens, outputTokens };
  const cached = counter(usage.prompt_tokens_details?.cached_tokens, usage.input_tokens_details?.cached_tokens);
  const reasoning = counter(usage.completion_tokens_details?.reasoning_tokens, usage.output_tokens_details?.reasoning_tokens);
  if (count(cached) && cached <= result.inputTokens) result.cachedInputTokens = cached;
  if (count(reasoning) && reasoning <= result.outputTokens) result.reasoningOutputTokens = reasoning;
  return result;
}

async function* frames(body) {
  const decoder = new TextDecoder();
  let pending = '', data = [];
  for await (const bytes of body) {
    const lines = (pending + decoder.decode(bytes, { stream: true })).split(/\r?\n/);
    pending = lines.pop();
    for (const line of lines) {
      if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      if (!line && data.length) {
        const value = data.join('\n');
        data = [];
        yield value;
      }
    }
  }
}

function createTextChat({ initial, getHistory, getModels, proxy, onEvent, onAuthExpired, onTurnCompleted }) {
  let { model, effort, lastUsage } = initial;
  let active;
  const state = () => ({ model, effort, lastUsage, running: !!active, threadId: null });
  function idle() {
    if (active) throw new Error('请等待当前回复结束');
  }
  function checkModel(id) {
    if (!MODELS.includes(id) || !getModels().includes(id)) throw new Error('请为纯对话选择可用的 GPT 模型');
  }
  function unsupported() { throw new Error('纯对话不支持此操作'); }
  function recordResponse(meta) {
    if (!active) return;
    active.meta = meta;
    if (meta.waitingMs) {
      onEvent({ type: 'error', turnId: active.turnId, code: 'RATE_LIMITED', retrying: true,
        message: '请求正在排队，约 ' + Math.ceil(meta.waitingMs / 1000) + ' 秒后自动继续' });
    }
  }

  async function run(turn, messages) {
    const { turnId, controller } = turn;
    const emit = (type, payload) => onEvent({ type, turnId, ...payload });
    const itemId = randomUUID();
    let text = '', finish, done = false, status = 'failed';
    let message = '回复中断，未收到完整内容';
    try {
      const { port, localKey } = await proxy.start();
      const response = await fetch('http://127.0.0.1:' + port + '/v1/chat/completions', {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { Authorization: 'Bearer ' + localKey, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ model, reasoning_effort: effort, stream: true, stream_options: { include_usage: true }, messages })
      });
      if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
        await response.body?.cancel();
        message = response.status === 413 ? '对话过长，请新建对话' : '请求失败，请检查模型和对话长度';
        throw new Error();
      }
      for await (const frame of frames(response.body)) {
        if (frame.trim() === '[DONE]') { done = true; break; }
        const chunk = JSON.parse(frame);
        if (chunk.error || chunk.type === 'error') {
          const code = chunk.error?.code || chunk.code || chunk.error?.type;
          if (/^[a-z0-9_.-]{1,64}$/i.test(code || '')) turn.meta.code = code;
          throw new Error();
        }
        const choice = chunk.choices?.[0];
        const delta = choice?.delta?.content;
        if (typeof delta === 'string' && delta) {
          text += delta;
          emit('agent-delta', { itemId, delta });
        }
        if (choice?.finish_reason) finish = choice.finish_reason;
        const usage = readUsage(chunk.usage);
        if (usage) {
          lastUsage = usage;
          emit('usage', usage);
        }
      }
      controller.signal.throwIfAborted();
      if (finish === 'length') message = '回复达到长度限制，内容已截断';
      else if (!text.trim()) message = '未收到回复内容';
      if (!done || !text.trim() || finish !== 'stop') throw new Error();
      emit('agent-message', { itemId, text });
      status = 'completed';
    } catch {
      if (controller.signal.aborted) status = 'interrupted';
      else {
        // Never surface raw error bodies, URLs, prompts or loopback credentials.
        const { status, code } = turn.meta;
        const known = billingError(code) || /^(invalid_desktop_token|developer_api_not_enabled|gateway_concurrency_limit|gateway_queue_full)$/i.test(code);
        const mapped = mapError({ code: 'CHAT_ERROR', message }, { status, code: known ? code : undefined });
        emit('error', { ...mapped, retrying: false });
        if (mapped.code === 'INVALID_DESKTOP_TOKEN') Promise.resolve().then(onAuthExpired).catch(() => {});
      }
    } finally {
      active = null;
      emit('turn-completed', { status, git: false, undoable: false, changed: { added: [], modified: [], deleted: [] } });
      Promise.resolve().then(onTurnCompleted).catch(() => {});
    }
  }

  function send({ text, attachments = [] }) {
    idle();
    if (!Array.isArray(attachments) || attachments.length) throw new Error('纯对话只支持文字，请新建普通对话使用附件');
    if (typeof text !== 'string' || !text.trim()) throw new Error('请输入消息');
    checkModel(model);
    const messages = transcript(getHistory());
    messages.push({ role: 'user', content: text.trim() });
    const turnId = randomUUID();
    onEvent({ type: 'turn-started', turnId, text: text.trim(), git: false, attachments: [] });
    lastUsage = null;
    active = { turnId, controller: new AbortController(), meta: {} };
    active.promise = run(active, messages);
    return { turnId };
  }
  async function interrupt() {
    const turn = active;
    turn?.controller.abort();
    await turn?.promise;
  }
  return {
    state, send, interrupt, recordResponse, turnBillingError: () => billingError(active?.meta?.code),
    setModel(id) { idle(); checkModel(id); model = id; return state(); },
    setEffort(value) {
      idle();
      if (!EFFORTS.includes(value)) throw new Error('无效的推理档位');
      effort = value;
      return state();
    },
    setPermissionMode: unsupported, approve: unsupported,
    async stop() { await interrupt(); await proxy.stop(); }
  };
}

module.exports = { createTextChat };
