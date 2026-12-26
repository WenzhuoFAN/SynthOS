'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSettings, websiteUrl } = require('../src/main/settings');

test('theme defaults to system, persists and rejects unknown values', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sd-settings-')), 'settings.json');
  const settings = createSettings({ file });
  assert.equal(settings.theme(), 'system');
  assert.equal(settings.setTheme('dark'), 'dark');
  assert.equal(createSettings({ file }).theme(), 'dark');
  assert.throws(() => settings.setTheme('neon'), /无效的主题/);
  fs.writeFileSync(file, '[]');
  assert.equal(settings.theme(), 'system');
});

test('website links are limited to the allowlisted entry points', () => {
  const base = 'https://synthos.example.invalid';
  assert.equal(websiteUrl(base, '/'), 'https://synthos.example.invalid/');
  assert.equal(websiteUrl(base, '/?settings=billing'), 'https://synthos.example.invalid/?settings=billing');
  assert.equal(websiteUrl(base, '/?settings=import_data'), 'https://synthos.example.invalid/?settings=import_data');
  assert.equal(websiteUrl(base, '/?settings=personalization'), 'https://synthos.example.invalid/?settings=personalization');
  for (const bad of ['/admin', '//evil.example/', 'https://evil.example/', '/?settings=admin:users', 'javascript:alert(1)']) {
    assert.throws(() => websiteUrl(base, bad), /无效的网址/, bad);
  }
});

test('desktop preferences validate all categories, persist folder picks and ignore invalid disk values', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synth-preferences-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'settings.json');
  const prefs = createSettings({ file });
  assert.equal(prefs.get().snapshots, 10);
  assert.equal(prefs.get().permissionMode, 'auto');
  const values = { language: 'en', defaultOpen: 'cursor', compact: true, fontSize: 17,
    model: 'gpt-6-luna', effort: 'xhigh', snapshots: 3, cleanupMerged: true,
    allowCommands: ['git status', 'pwd'], riskCommands: ['git reset'] };
  prefs.update(values);
  prefs.setFolder('worktreeRoot', root);
  const current = createSettings({ file }).get();
  for (const [key, value] of Object.entries(values)) assert.deepEqual(current[key], value);
  assert.equal(current.worktreeRoot, root);
  for (const patch of [{ language: 'bad' }, { snapshots: -1 }, { fontSize: 42 }, { model: 'unknown' },
    { defaultWorkspaceRoot: '/' }, { cleanupMerged: 'yes' }, { allowCommands: ['rm -rf *'] }, { anything: 'x' }]) {
    assert.throws(() => prefs.update(patch), /无效|只读/);
  }
  assert.throws(() => prefs.setFolder('worktreeRoot', 'relative'), /无效/);
  fs.writeFileSync(file, JSON.stringify({ snapshots: 0, fontSize: 'foo', permissionMode: 'bad', theme: 'light' }));
  assert.equal(prefs.get().snapshots, 10);
  assert.equal(prefs.get().theme, 'light');
});
