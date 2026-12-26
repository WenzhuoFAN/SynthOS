'use strict';

const http = require('node:http');
const { randomBytes, createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');

const SESSION = 'desktop-session';
const MESSAGES = {
  DEVELOPER_API_NOT_ENABLED: '账号尚未开通开发者 API，请联系管理员开通后再登录桌面端。',
  ACCESS_DENIED: '已取消授权',
  ACCOUNT_MISMATCH: '浏览器与桌面端登录的账号不同。请在浏览器切换到桌面端账号后重试。',
  STATE_MISMATCH: '授权验证失败，请重新登录',
  LOGIN_TIMEOUT: '登录超时。浏览器没有跳回？请检查安全软件是否拦截了本机回调',
  INVALID_DESKTOP_TOKEN: '登录已过期，请重新登录',
  AUTH_FAILED: '登录失败，请稍后重试'
};

function authError(code, status) {
  return Object.assign(new Error(MESSAGES[code] || MESSAGES.AUTH_FAILED), { code, status });
}

function createAuth({ baseUrl, keychain, openExternal, fetchImpl = fetch, loginTimeoutMs = 300000 }) {
  const events = new EventEmitter();
  let session = null;
  let access = null;
  let expiresAt = 0;
  let pendingLogin;
  let cancelLogin;
  let refreshing;
  let replacing;
  let loggingOut;
  const ready = Promise.resolve().then(async () => {
    const stored = await keychain.get(SESSION);
    if (stored) {
      try { session = JSON.parse(stored); } catch { /* Ignore unreadable records. */ }
      if (!session?.refreshToken || !session?.email) session = null;
    }
  });
  const view = () => ({ loggedIn: !!session, email: session?.email || null });
  const change = () => events.emit('change', view());

  async function post(route, body, token) {
    let response;
    try {
      response = await fetchImpl(new URL('/api/v1/synthos/desktop/' + route, baseUrl), {
        method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify(body), signal: AbortSignal.timeout(30000)
      });
    } catch { throw authError('AUTH_FAILED'); }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const raw = data.error?.code || data.detail?.code || data.code;
      const code = raw?.toUpperCase();
      throw authError(code === 'INVALID_GRANT' ? 'INVALID_DESKTOP_TOKEN' : code || 'AUTH_FAILED', response.status);
    }
    return data;
  }

  async function saveTokens(data) {
    if (!data.access_token || !data.refresh_token || !data.email || !(data.expires_in > 0)) {
      throw authError('AUTH_FAILED');
    }
    const next = { refreshToken: data.refresh_token, email: data.email };
    await keychain.set(SESSION, JSON.stringify(next));
    session = next;
    access = data.access_token;
    expiresAt = Date.now() + data.expires_in * 1000;
    change();
    return access;
  }

  async function clear() {
    session = null;
    access = null;
    expiresAt = 0;
    try { await keychain.remove(SESSION); } finally { change(); }
  }

  function browserCode() {
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    return new Promise((resolve, reject) => {
      let finished = false;
      let redirectUri;
      const finish = (error, value) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        cancelLogin = null;
        events.emit('login-url', { url: null });
        server.close();
        server.closeAllConnections();
        error ? reject(error) : resolve(value);
      };
      const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (req.method !== 'GET' || url.pathname !== '/callback') {
          res.writeHead(404).end();
          return;
        }
        if (url.searchParams.get('state') !== state) {
          // A stray or forged request must not cancel the real login; keep waiting for the right state.
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
          res.end('授权链接无效');
          return;
        }
        let error;
        if (url.searchParams.has('error')) {
          error = authError(url.searchParams.get('error').toUpperCase());
        } else if (!url.searchParams.get('code')) error = authError('AUTH_FAILED');
        res.writeHead(error ? 400 : 200, {
          'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'", Connection: 'close'
        });
        res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>SynthOS</title><p>' +
          (error ? error.message : '授权已完成，请返回 SynthOS 桌面端。') + '</p>', () => {
          finish(error, { code: url.searchParams.get('code'), code_verifier: verifier, redirect_uri: redirectUri });
        });
      });
      const timer = setTimeout(() => finish(authError('LOGIN_TIMEOUT')), loginTimeoutMs);
      cancelLogin = () => finish(authError('ACCESS_DENIED'));
      server.once('error', () => finish(authError('AUTH_FAILED')));
      server.listen(0, '127.0.0.1', () => {
        if (finished) { server.close(); return; }
        redirectUri = 'http://127.0.0.1:' + server.address().port + '/callback';
        const url = new URL('/desktop-auth', baseUrl);
        url.search = new URLSearchParams({
          state, code_challenge: challenge, code_challenge_method: 'S256', redirect_uri: redirectUri
        });
        events.emit('login-url', { url: url.href });
        Promise.resolve().then(() => openExternal(url.href)).catch(() => finish(authError('AUTH_FAILED')));
      });
    });
  }

  function login() {
    if (!pendingLogin) {
      pendingLogin = (async () => {
        await ready;
        if (loggingOut) throw authError('ACCESS_DENIED');
        const signedIn = session?.email;
        const body = await browserCode();
        const data = await post('token', { grant_type: 'authorization_code', ...body });
        // Refresh rotation can finish while the user is in the browser. Swap only
        // after it settles, and only if this is still the original account.
        await refreshing?.catch(() => {});
        const previous = session?.refreshToken;
        try {
          if (loggingOut || signedIn !== session?.email) throw authError('ACCESS_DENIED');
          if (signedIn && data.email !== signedIn) throw authError('ACCOUNT_MISMATCH');
          replacing = saveTokens(data);
          await replacing;
        } catch (error) {
          if (data.refresh_token) await post('logout', { refresh_token: data.refresh_token }).catch(() => {});
          throw error;
        } finally { replacing = null; }
        if (previous) await post('logout', { refresh_token: previous }).catch(() => {});
        return { email: data.email };
      })().finally(() => { pendingLogin = null; });
    }
    return pendingLogin;
  }

  async function getAccessToken({ forceRefresh = false, previousToken } = {}) {
    await ready;
    await replacing?.catch(() => {});
    if (loggingOut || !session) throw authError('INVALID_DESKTOP_TOKEN', 401);
    if (access && Date.now() < expiresAt - 30000 && (!forceRefresh || (previousToken && previousToken !== access))) {
      return access;
    }
    if (!refreshing) {
      refreshing = (async () => {
        try {
          return await saveTokens(await post('token', { grant_type: 'refresh_token', refresh_token: session.refreshToken }));
        } catch (error) {
          if (error.code === 'INVALID_DESKTOP_TOKEN' || error.status === 401) await clear();
          throw error;
        }
      })().finally(() => { refreshing = null; });
    }
    return refreshing;
  }

  function logout() {
    if (!loggingOut) {
      loggingOut = (async () => {
        cancelLogin?.();
        await ready;
        await pendingLogin?.catch(() => {});
        await refreshing?.catch(() => {});
        try {
          if (session) await post('logout', { refresh_token: session.refreshToken }, access);
        } catch { /* Local sign-out also works offline. */ }
        await clear();
        return true;
      })().finally(() => { loggingOut = null; });
    }
    return loggingOut;
  }

  function cancelAuthorization() {
    if (!cancelLogin) return false;
    cancelLogin();
    return true;
  }

  return { login, logout, cancelAuthorization, getAccessToken, state: async () => { await ready; return view(); }, on: events.on.bind(events) };
}

module.exports = { createAuth };
