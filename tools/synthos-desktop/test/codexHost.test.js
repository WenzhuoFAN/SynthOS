'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createCodexHost, resolveCodexPath, buildChildEnv } = require('../src/main/codexHost');

function fakeServerOpts() {
  const script = path.join(__dirname, 'fixtures/fake-app-server');
  return process.platform === 'win32'
    ? { codexPath: process.execPath, codexArgs: [script] }
    : { codexPath: script };
}

test('JSON-RPC requests, UTF-8 notifications, server requests/replies, env and process cleanup', async t => {
  let resolveResponse;
  const response = new Promise(resolve => { resolveResponse = resolve; });
  const notifications = [];
  const exits = [];
  const host = createCodexHost({
    ...fakeServerOpts(), codexHome: __dirname,
    env: { OPENAI_API_KEY: 'must-not-leak' },
    onNotification(method, params) {
      notifications.push({ method, params });
      if (method === 'test/response') resolveResponse(params);
    },
    onServerRequest(id, method, params) {
      assert.equal(method, 'test/request');
      assert.equal(params.value, 42);
      host.respond(id, { decision: 'accept' });
    },
    onExit: info => exits.push(info)
  });
  t.after(() => host.stop());
  const init = await host.start();
  assert.equal(init.userAgent, 'fake-app-server');
  assert.equal(init.clientVersion, require('../package.json').version);
  const result = await host.request('test/ping', { text: 'echo' });
  assert.equal(result.text, 'echo');
  assert.equal(result.secret, null);
  assert.deepEqual(await response, { decision: 'accept' });
  assert.deepEqual(notifications[0], { method: 'test/notification', params: { text: '你好' } });
  const tree = await host.request('test/spawnChild');
  assert.ok(tree.childPid > 0);
  await host.stop();
  assert.equal(exits.length, 1);
  assert.throws(() => process.kill(result.pid, 0), { code: 'ESRCH' });
  assert.throws(() => process.kill(tree.childPid, 0), { code: 'ESRCH' });
});

test('Windows env whitelist is case-insensitive, normalizes Path and includes required system vars', () => {
  const env = buildChildEnv(
    {
      Path: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
      USERPROFILE: 'C:\\Users\\demo',
      APPDATA: 'C:\\Users\\demo\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
      TEMP: 'C:\\Temp',
      TMP: 'C:\\Temp',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      OPENAI_API_KEY: 'must-not-leak',
      SECRET_TOKEN: 'hidden'
    },
    {
      PATH: 'C:\\Custom\\Bin',
      SYNTHOS_LOCAL_KEY: 'local-key-123'
    },
    {
      codexPath: 'C:\\App\\resources\\codex\\x86_64-pc-windows-msvc\\bin\\codex.exe',
      codexHome: 'C:\\Users\\demo\\AppData\\Roaming\\SynthOS\\codex',
      platform: 'win32'
    }
  );
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.SECRET_TOKEN, undefined);
  assert.equal(env.PATH, undefined);
  assert.equal(env.Path, 'C:\\App\\resources\\codex\\x86_64-pc-windows-msvc\\codex-path;C:\\Custom\\Bin');
  assert.equal(env.SystemRoot, 'C:\\Windows');
  assert.equal(env.USERPROFILE, 'C:\\Users\\demo');
  assert.equal(env.ComSpec, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(env['ProgramFiles(x86)'], 'C:\\Program Files (x86)');
  assert.equal(env.SYNTHOS_LOCAL_KEY, 'local-key-123');
  assert.equal(env.CODEX_HOME, 'C:\\Users\\demo\\AppData\\Roaming\\SynthOS\\codex');
});

test('resolveCodexPath selects platform-specific binary path', () => {
  const winPath = resolveCodexPath({ isPackaged: true, resourcesPath: 'C:\\App\\resources', platform: 'win32' });
  assert.ok(winPath.endsWith(path.join('codex', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe')));
  const macPath = resolveCodexPath({ isPackaged: true, resourcesPath: '/App/Resources', platform: 'darwin' });
  assert.ok(macPath.endsWith(path.join('codex', 'aarch64-apple-darwin', 'bin', 'codex')));
});
