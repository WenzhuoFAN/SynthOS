'use strict';

// Web chats never enter the Codex project index or event log. Ask for metadata
// first and fetch a single branch only after the user opens that conversation.
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const invalid = () => new Error('网页对话数据无效，请刷新后重试');
const expired = () => new Error('登录状态已变化，请重新打开网页对话');

function requestBody(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw invalid();
  if ('id' in options) {
    const { id, before } = options;
    if (!validId(id) || (before != null && (!Number.isSafeInteger(before) || before < 1))) throw invalid();
    return before ? { id, before } : { id };
  }
  const { offset = 0, query = '', archived = false } = options;
  if (typeof query !== 'string' || query.length > 120 || typeof archived !== 'boolean' ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > 10000000) throw invalid();
  return { offset, query: query.trim(), archived };
}

function displayData(body, data) {
  const title = value => {
    if (typeof value !== 'string') throw invalid();
    return value.trim().slice(0, 512) || '未命名对话';
  };
  if (body.id) {
    if (data?.id !== body.id || !Array.isArray(data.messages) || data.messages.length > 100 ||
        (data.before !== null && (!Number.isSafeInteger(data.before) || data.before < 1 ||
        data.before >= (body.before ?? Infinity)))) throw invalid();
    const messages = data.messages.map(message => {
      if (!['user', 'assistant'].includes(message?.role) || typeof message.text !== 'string' || message.text.length > 480000) {
        throw invalid();
      }
      return { role: message.role, text: message.text, attachments: message.attachments === true, truncated: message.truncated === true };
    });
    return { id: body.id, title: title(data.title), messages, before: data.before };
  }
  if (!Array.isArray(data?.items) || data.items.length > 30 ||
      (data.next !== null && (!data.items.length || data.next !== body.offset + data.items.length))) throw invalid();
  const items = data.items.map(item => {
    if (!validId(item?.id) || !Number.isSafeInteger(item.updatedAt) || isNaN(new Date(item.updatedAt).getTime())) throw invalid();
    return { id: item.id, title: title(item.title), updatedAt: item.updatedAt, pinned: item.pinned === true };
  });
  return { items, next: data.next };
}

function createWebHistory({ baseUrl, auth, openBrowser, fetchImpl = fetch }) {
  let scope;
  function reset() {
    scope?.controller.abort();
    scope = null;
  }
  auth.on?.('change', user => {
    if (!user.loggedIn || scope?.email !== user.email) reset();
  });

  async function exchange(body, uploadFor, signal) {
    const { loggedIn, email } = await auth.state();
    if (!loggedIn || !email || (uploadFor && email !== uploadFor) || signal?.aborted) throw expired();
    if (scope?.email !== email) {
      reset();
      scope = { email, controller: new AbortController(), opened: new Set() };
    }
    const active = scope;
    const ensureCurrent = () => { if (active !== scope || signal?.aborted) throw expired(); };
    const url = new URL('/api/v1/synthos/desktop/history' + (uploadFor ? '/sync' : ''), baseUrl);
    const request = async token => {
      ensureCurrent();
      try {
        return await fetchImpl(url, { method: 'POST', redirect: 'error', cache: 'no-store',
          signal: AbortSignal.any([active.controller.signal, AbortSignal.timeout(15000), signal].filter(Boolean)),
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify(body) });
      } catch {
        ensureCurrent();
        throw Object.assign(new Error('无法连接 SynthOS，请检查网络后重试'), { retryLater: true });
      }
    };
    const token = await auth.getAccessToken({});
    let response = await request(token);
    ensureCurrent();
    if (response.status === 401) {
      response = await request(await auth.getAccessToken({ forceRefresh: true, previousToken: token }));
    }
    const data = await response.json().catch(() => null);
    ensureCurrent();
    if (!response.ok) {
      if ([401, 403].includes(response.status)) active.opened.clear();
      if (uploadFor) throw Object.assign(new Error('暂未同步'), { retryLater: ![409, 413, 422].includes(response.status) });
      if (response.status === 401 || response.status === 403) throw new Error('当前账号无法查看网页对话，请重新登录');
      if (response.status === 404 && body.id) {
        active.opened.delete(body.id);
        throw Object.assign(new Error('这条对话已不存在或无法访问，请刷新列表'), { code: 'CHAT_NOT_FOUND' });
      }
      if (response.status === 429) throw new Error('操作过于频繁，请稍后重试');
      throw new Error('网页对话暂时无法加载，请稍后重试');
    }
    return { data, active };
  }

  // This is only wired to the main-process thread store, never to a renderer method.
  async function upload(body, email, signal) {
    if (!email) throw expired();
    const { data } = await exchange(body, email, signal);
    if (data?.removed === true) return { removed: true };
    if (!validId(data?.id) || typeof data.changed !== 'boolean') throw invalid();
    return { id: data.id, changed: data.changed };
  }

  async function read(options) {
    const body = requestBody(options);
    const { data, active } = await exchange(body);
    if (active !== scope) throw expired();
    const result = displayData(body, data);
    if (body.id) active.opened.add(body.id);
    return result;
  }

  async function open(id) {
    const active = scope;
    const user = await auth.state();
    if (!validId(id) || !user.loggedIn || !active || active !== scope ||
        user.email !== active.email || !active.opened.has(id)) throw invalid();
    // The browser uses its own normal sign-in. Never put a credential in a link.
    try { await openBrowser(new URL('/c/' + id, baseUrl).href); }
    catch { throw new Error('无法打开默认浏览器，请检查系统设置'); }
    return true;
  }
  return { read, open, upload };
}

module.exports = { createWebHistory };
