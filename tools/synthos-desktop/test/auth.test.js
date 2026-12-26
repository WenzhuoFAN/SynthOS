'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { createAuth } = require('../src/main/auth');
const { createKeychain } = require('../src/main/keychain');

async function setup(t, mode = 'success') {
  let challenge, redirectUri, refreshCount = 0, logoutBody;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    res.setHeader('Content-Type', 'application/json');
    if (req.url.endsWith('/logout')) {
      logoutBody = body;
      return res.end(JSON.stringify({ ok: true }));
    }
    if (body.grant_type === 'authorization_code') {
      assert.equal(body.code, 'fake-code');
      assert.equal(body.redirect_uri, redirectUri);
      assert.equal(createHash('sha256').update(body.code_verifier).digest('base64url'), challenge);
    } else {
      assert.equal(body.refresh_token, 'refresh-' + refreshCount);
      refreshCount++;
    }
    res.end(JSON.stringify({ access_token: 'access-' + refreshCount, refresh_token: 'refresh-' + refreshCount,
      expires_in: 1800, email: 'test@example.test' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const keychain = createKeychain({ platform: 'test', dev: true });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const changes = [];
  const auth = createAuth({ baseUrl, keychain, openExternal: async raw => {
    const url = new URL(raw);
    assert.equal(url.pathname, '/desktop-auth');
    challenge = url.searchParams.get('code_challenge');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    redirectUri = url.searchParams.get('redirect_uri');
    const callback = new URL(redirectUri);
    if (mode === 'mismatch') {
      // A forged callback with a wrong state is rejected but must not cancel the pending login.
      const forged = new URL(redirectUri);
      forged.searchParams.set('state', 'incorrect');
      forged.searchParams.set('code', 'attacker-code');
      const bad = await fetch(forged);
      assert.equal(bad.status, 400);
      await bad.text();
    }
    callback.searchParams.set('state', url.searchParams.get('state'));
    callback.searchParams.set(mode === 'disabled' ? 'error' : 'code', mode === 'disabled' ? 'developer_api_not_enabled' : 'fake-code');
    const result = await fetch(callback);
    assert.equal(result.status, mode === 'disabled' ? 400 : 200);
    await result.text();
  } });
  auth.on('change', state => changes.push(state));
  return { auth, keychain, changes, counts: () => ({ refreshCount, logoutBody }) };
}

test('browser PKCE login, refresh rotation, persisted session and logout', async t => {
  const { auth, keychain, changes, counts } = await setup(t);
  assert.deepEqual(await auth.state(), { loggedIn: false, email: null });
  assert.deepEqual(await auth.login(), { email: 'test@example.test' });
  assert.equal(await auth.getAccessToken(), 'access-0');
  const tokens = await Promise.all([auth.getAccessToken({ forceRefresh: true }), auth.getAccessToken({ forceRefresh: true })]);
  assert.deepEqual(tokens, ['access-1', 'access-1']);
  assert.equal(counts().refreshCount, 1);
  assert.equal(JSON.parse(await keychain.get('desktop-session')).refreshToken, 'refresh-1');
  assert.equal(await auth.logout(), true);
  assert.deepEqual(counts().logoutBody, { refresh_token: 'refresh-1' });
  assert.equal(await keychain.get('desktop-session'), null);
  assert.deepEqual(changes.at(-1), { loggedIn: false, email: null });
});

test('a forged callback with the wrong state is ignored and the real login still succeeds', async t => {
  const { auth } = await setup(t, 'mismatch');
  assert.deepEqual(await auth.login(), { email: 'test@example.test' });
  assert.equal((await auth.state()).loggedIn, true);
});

test('developer API disabled error is mapped to Chinese', async t => {
  const { auth } = await setup(t, 'disabled');
  await assert.rejects(auth.login(), { code: 'DEVELOPER_API_NOT_ENABLED', message: /尚未开通/ });
});

test('login emits login-url for manual copy and maps timeout with loopback guidance', async () => {
  const keychain = createKeychain({ platform: 'test', dev: true });
  const urls = [];
  const auth = createAuth({
    baseUrl: 'https://synthos.example.invalid',
    keychain,
    openExternal: async () => {},
    loginTimeoutMs: 50
  });
  auth.on('login-url', payload => urls.push(payload.url));
  await assert.rejects(auth.login(), {
    code: 'LOGIN_TIMEOUT',
    message: /浏览器没有跳回？请检查安全软件是否拦截了本机回调/
  });
  assert.equal(urls.length, 2);
  assert.match(urls[0], /^https:\/\/synthos\.example\.invalid\/desktop-auth\?/);
  assert.match(urls[0], /redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A\d+%2Fcallback/);
  assert.equal(urls[1], null);
});

test('cancelling browser consent leaves the current session alone and frees the callback', async () => {
  const keychain = createKeychain({ platform: 'test', dev: true });
  await keychain.set('desktop-session', JSON.stringify({ refreshToken: 'unused', email: 'one@example.test' }));
  const opened = Promise.withResolvers();
  const auth = createAuth({ baseUrl: 'https://example.test', keychain, openExternal: opened.resolve, loginTimeoutMs: 1000 });
  const attempt = assert.rejects(auth.login(), { code: 'ACCESS_DENIED' });
  await opened.promise;
  assert.equal(auth.cancelAuthorization(), true);
  await attempt;
  assert.equal(auth.cancelAuthorization(), false);
  assert.deepEqual(await auth.state(), { loggedIn: true, email: 'one@example.test' });
});

test('normal desktop login syncs by default and never replaces a signed-in user with another account', async () => {
  const keychain = createKeychain({ platform: 'test', dev: true });
  await keychain.set('desktop-session', JSON.stringify({ refreshToken: 'previous', email: 'one@example.test' }));
  let target = 'two@example.test';
  const loggedOut = [], requests = [];
  const auth = createAuth({
    baseUrl: 'https://example.test', keychain,
    openExternal: async url => {
      const params = new URL(url).searchParams;
      requests.push(params.get('history'));
      const callback = new URL(params.get('redirect_uri'));
      callback.search = new URLSearchParams({ state: params.get('state'), code: 'qa-code' });
      await (await fetch(callback)).text();
    },
    fetchImpl: async (url, options) => {
      if (url.pathname.endsWith('/logout')) {
        loggedOut.push(JSON.parse(options.body).refresh_token);
        return Response.json({ ok: true });
      }
      return Response.json({ email: target, access_token: 'access', refresh_token: 'new-' + target,
        expires_in: 1800 });
    }
  });
  await assert.rejects(auth.login(), { code: 'ACCOUNT_MISMATCH' });
  assert.equal((await auth.state()).email, 'one@example.test');
  assert.equal(JSON.parse(await keychain.get('desktop-session')).refreshToken, 'previous');
  target = 'one@example.test';
  await auth.login();
  assert.deepEqual(requests, [null, null]);
  assert.deepEqual(loggedOut, ['new-two@example.test', 'previous']);
  assert.equal(JSON.parse(await keychain.get('desktop-session')).refreshToken, 'new-one@example.test');
});
