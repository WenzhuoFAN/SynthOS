'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { openPlan, searchFiles, editorChoices } = require('../src/main/integration');

test('open plans use argv and cwd for spaces and shell characters on both platforms', () => {
  const folder = '/Users/demo/source & test';
  const mac = openPlan('vscode', folder, { platform: 'darwin', exists: () => true });
  assert.equal(mac.command, '/usr/bin/open');
  assert.equal(mac.args.at(-1), folder);
  const win = 'C:\\Dev\\数据 & 进度';
  const opts = { platform: 'win32', exists: p => p.endsWith('Cursor.exe'), env: { LOCALAPPDATA: 'C:\\Apps' } };
  assert.deepEqual(editorChoices(opts).map(x => x.id), ['cursor']);
  const editor = openPlan('editor', win, opts);
  assert.equal(editor.args[0], win);
  assert.match(editor.command, /Cursor\.exe$/);
  const terminal = openPlan('terminal', win, opts);
  assert.equal(terminal.cwd, win);
  assert.equal(terminal.args.join(' ').includes(win), false);
  assert.throws(() => openPlan('other', folder), /打开/);
  assert.throws(() => openPlan('vscode', win, opts), /安装/);
});

test('workspace references find nested files and never descend into git metadata or linked directories', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synth-refs-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  for (const dir of ['src', '.git', 'node_modules', 'other']) {
    fs.mkdirSync(path.join(root, dir));
    fs.writeFileSync(path.join(root, dir, 'demo report.md'), 'example');
  }
  fs.symlinkSync(path.join(root, 'other'), path.join(root, 'link'), 'junction');
  assert.deepEqual(await searchFiles(root, 'REPORT'), ['other/demo report.md', 'src/demo report.md']);
  assert.deepEqual(await searchFiles(root, '../'), []);
});
