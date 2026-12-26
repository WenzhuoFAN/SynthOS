'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { writeCodexConfig } = require('../src/main/codexHost');
const { createWork } = require('../src/main/work');

const uiDir = path.join(__dirname, '..', 'src', 'ui');

test('UI references in app.js exist in index.html, CSP blocks external resources, and 0.3.1 UI guarantees hold', async () => {
  const [html, app, demo, logo] = await Promise.all([
    fs.readFile(path.join(uiDir, 'index.html'), 'utf8'),
    fs.readFile(path.join(uiDir, 'app.js'), 'utf8'),
    fs.readFile(path.join(uiDir, 'demo.js'), 'utf8'),
    fs.readFile(path.join(uiDir, 'logo.svg'), 'utf8')
  ]);

  const referencedIds = new Set();
  for (const match of app.matchAll(/\$\(\s*(['"])([^'"]+)\1\s*\)/g)) referencedIds.add(match[2]);
  assert.ok(referencedIds.size >= 30, 'expected app.js to reference the main UI elements');

  const htmlIds = new Set();
  for (const match of html.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)) htmlIds.add(match[1]);
  for (const id of referencedIds) {
    assert.ok(htmlIds.has(id), `app.js references #${id}, but index.html has no matching id="${id}"`);
  }

  // Strict CSP & zero dynamic innerHTML
  const cspTag = /<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy["'][^>]*>/i.exec(html);
  assert.ok(cspTag, 'index.html must declare a Content-Security-Policy meta tag');
  assert.match(cspTag[0], /\bdefault-src\s+'self'/);
  assert.match(cspTag[0], /\bconnect-src\s+'none'/);
  assert.match(cspTag[0], /\bobject-src\s+'none'/);
  assert.doesNotMatch(html, /https?:\/\//i, 'index.html must not reference external http(s) resources');
  assert.doesNotMatch(html, /\b(?:src|href)\s*=\s*["']\s*\/\//i, 'index.html must not reference protocol-relative resources');
  assert.doesNotMatch(app, /\binnerHTML\b/, 'app.js must never use innerHTML');
  assert.doesNotMatch(demo, /\binnerHTML\b/, 'demo.js must never use innerHTML');

  assert.match(logo, /^\s*(?:<\?xml[\s\S]*?\?>\s*)?<svg\b/i, 'logo.svg must be a valid svg document');
  assert.match(logo, /<\/svg>\s*$/i, 'logo.svg must close the svg root element');

  // Removed legacy copy and big sidebar workspace card must not appear in index.html
  for (const removed of [
    '在你的电脑上',
    '派活给 AI',
    '安全沙箱隔离',
    '支持有效付费订阅',
    '仅限工作区内修改',
    '用浏览器登录 SynthOS',
    'class="workspace-card"',
    'id="workspace-subpath"',
    'id="logout-button"'
  ]) {
    assert.equal(html.includes(removed), false, `index.html must not contain removed copy/element: ${removed}`);
  }

  // Required 0.3.1 & 0.3.2 UI elements and copy
  for (const required of [
    'id="login-button"',
    '复制链接',
    '新对话',
    '项目',
    '升级套餐 / 充值',
    '余额与用量',
    '从 ChatGPT 迁移聊天记录',
    '个性化设置',
    '更多选项',
    '打开默认工作区文件夹',
    '访问 SynthOS 网页版',
    '查看当前版本',
    '设置',
    '登出',
    '跟随系统',
    '浅色',
    '深色',
    '检查更新',
    '下载更新',
    '打开安装包',
    '请将 SynthOS 拖入“应用程序”覆盖更新',
    'id="avatar-update-dot"',
    'id="menu-update"',
    'role="menu"',
    'role="menuitem"',
    'role="dialog"'
  ]) {
    assert.equal(html.includes(required), true, `index.html missing required element/copy: ${required}`);
  }

  // Platform shortcut hints, reveal labels, new IPC calls & events in app.js
  for (const token of [
    '⌘N', '⌘,', 'Ctrl+N', 'Ctrl+.',
    '在访达中显示', '在资源管理器中显示',
    '选择本地文件夹...', '从列表移除', '已不存在',
    'getAppInfo', 'setTheme', 'getProjects', 'selectProject', 'removeProject', 'revealProject', 'openDefaultWorkspaceRoot',
    'getUpdateState', 'checkForUpdates', 'downloadUpdate', 'cancelUpdate', 'installUpdate',
    '正在检查更新…', '已是最新版本', '正在校验安装包…', '立即安装并重启', '打开安装包',
    "event.type === 'shortcut'", "event.type === 'projects'", "event.type === 'update'",
    '/?settings=billing', '/?settings=import_data', '/?settings=personalization'
  ]) {
    assert.equal(app.includes(token), true, `app.js missing expected token: ${token}`);
  }

  // Matching fakes in demo.js
  for (const method of [
    'getAppInfo', 'setTheme', 'getProjects', 'selectProject', 'removeProject', 'revealProject', 'openDefaultWorkspaceRoot', 'openWebsite',
    'getUpdateState', 'checkForUpdates', 'downloadUpdate', 'cancelUpdate', 'installUpdate'
  ]) {
    assert.equal(demo.includes(method), true, `demo.js missing fake IPC method: ${method}`);
  }
});

test('writeCodexConfig emits Windows sandbox settings only on win32', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'synthos-win-ui-ipc-codex-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const winHome = path.join(dir, 'win');
  await writeCodexConfig(winHome, { port: 18443, model: 'gpt-6.2-sol', platform: 'win32' });
  const winConfig = await fs.readFile(path.join(winHome, 'config.toml'), 'utf8');
  assert.match(winConfig, /^\[windows\]\s*$/m);
  assert.match(winConfig, /^sandbox\s*=\s*"unelevated"\s*$/m);
  assert.match(winConfig, /^network_access\s*=\s*false\s*$/m);
  assert.match(winConfig, /^exclude\s*=\s*\["SYNTHOS_LOCAL_KEY"\]\s*$/m);

  const macHome = path.join(dir, 'darwin');
  await writeCodexConfig(macHome, { port: 18443, model: 'gpt-6.2-sol', platform: 'darwin' });
  const macConfig = await fs.readFile(path.join(macHome, 'config.toml'), 'utf8');
  assert.doesNotMatch(macConfig, /^\s*\[windows\]\s*$/m);
  assert.match(macConfig, /^sandbox_mode\s*=\s*"workspace-write"\s*$/m);
});

test('work.interrupt ends the active turn as interrupted and keeps threadId', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'synthos-win-ui-ipc-work-'));
  const workspace = path.join(dir, 'workspace');
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace, 'example.txt'), 'before');

  const events = [];
  const listeners = new Set();
  const fakeServer = path.join(__dirname, 'fixtures', 'fake-app-server');
  const codexOpts = process.platform === 'win32'
    ? { codexPath: process.execPath, codexArgs: [fakeServer] }
    : { codexPath: fakeServer };
  const work = createWork({
    ...codexOpts,
    codexHome: path.join(dir, 'codex'),
    snapshotRoot: path.join(dir, 'snapshots'),
    proxy: { start: async () => ({ port: 12345, localKey: 'fake' }) },
    onEvent: event => {
      events.push(event);
      for (const listener of [...listeners]) listener(event);
    }
  });
  t.after(async () => {
    await work.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });

  function waitFor(type) {
    return new Promise(resolve => {
      const existing = events.find(event => event.type === type);
      if (existing) return resolve(existing);
      const listener = event => {
        if (event.type !== type) return;
        listeners.delete(listener);
        resolve(event);
      };
      listeners.add(listener);
    });
  }

  work.setWorkspace(workspace);
  const approvalPromise = waitFor('approval');
  const { turnId } = await work.send({ text: 'test' });
  const approval = await approvalPromise;
  assert.equal(approval.turnId, turnId);
  assert.equal(work.state().running, true);

  await work.interrupt();

  const completion = await waitFor('turn-completed');
  assert.equal(completion.turnId, turnId);
  assert.equal(completion.status, 'interrupted');
  assert.equal(work.state().running, false);
  assert.equal(work.state().threadId, 'thread-1');
});

test('all desktop renderer modules use local scripts and DOM text nodes behind the strict CSP', async () => {
  const html = await fs.readFile(path.join(uiDir, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /unsafe-inline|unsafe-eval|\son(?:click|load|error|input|submit)\s*=/i);
  const ids = Array.from(html.matchAll(/\bid="([^"]+)"/g), m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  const sources = [...html.matchAll(/<script src="([\w.-]+)" defer><\/script>/g)].map(m => m[1]);
  assert.equal(sources.length, html.match(/<script/g).length);
  for (const file of [...sources, 'demo.js']) {
    const source = await fs.readFile(path.join(uiDir, file), 'utf8');
    assert.doesNotMatch(source, /\b(?:innerHTML|outerHTML|insertAdjacentHTML|eval|new Function)\b/, file);
    for (const match of source.matchAll(/\$\(\s*(['"])([^'"]+)\1\s*\)/g)) {
      assert.ok(ids.includes(match[2]), file + ' references a missing element ' + match[2]);
    }
  }
});
