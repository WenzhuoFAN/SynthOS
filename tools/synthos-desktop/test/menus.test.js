'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { projectMenu, threadMenu, openMenu } = require('../src/ui/menus');
const enabled = items => items.filter(item => item && !item.disabled).map(item => item.id);

test('project menu protects the default workspace and disables unsafe actions for missing directories', () => {
  const normal = projectMenu({ path: '/code', git: true }, { platform: 'darwin', editors: [{ id: 'vscode', name: 'VS Code' }] });
  assert.deepEqual(enabled(normal), ['new', 'worktree', 'vscode', 'folder', 'terminal', 'remove']);
  assert.match(normal.find(i => i?.id === 'folder').label, /访达/);
  assert.deepEqual(enabled(projectMenu({ path: '/gone', missing: true }, {})), ['remove']);
  assert.deepEqual(enabled(projectMenu({ path: null }, {})), ['new', 'folder', 'terminal']);
  assert.equal(enabled(projectMenu({ path: '/code', running: true }, {})).includes('remove'), false);
});

test('open menu maps available editors and Windows Explorer', () => {
  const menu = openMenu({ platform: 'win32', editors: [{ id: 'cursor' }] });
  assert.deepEqual(enabled(menu), ['cursor', 'folder', 'terminal']);
  assert.match(menu.find(i => i?.id === 'folder').label, /资源管理器/);
});

test('thread actions invert pin/archive modes and stop before deleting active work', () => {
  const active = threadMenu({ running: true, pinned: true });
  assert.deepEqual(enabled(active), ['open-tab', 'unpin', 'rename', 'copy-id', 'copy-summary', 'delete']);
  assert.equal(active.at(-1).danger, true);
  assert.deepEqual(enabled(threadMenu({ archived: true })), ['pin', 'rename', 'copy-id', 'copy-summary', 'restore', 'delete']);
});

test('thread tabs retain running work, replace idle tabs, deduplicate, and close without deleting history', () => {
  const { createThreadTabs } = require('../src/ui/tabs');
  const tabs = createThreadTabs();
  const rows = ['a', 'b', 'c', 'd'].map(id => ({ id }));
  const ids = () => tabs.list(rows).map(item => item.id);
  tabs.select(null, 'a');
  tabs.select('a', 'b');
  assert.deepEqual(ids(), ['b']);
  tabs.select('b', 'c', true);
  tabs.select('c', 'b', true);
  assert.deepEqual(ids(), ['b', 'c']);
  tabs.select('b', 'd', true);
  assert.equal(tabs.neighbor('d'), 'c');
  assert.equal(tabs.neighbor('b'), 'c');
  tabs.close('b');
  assert.deepEqual(ids(), ['c', 'd']);
  assert.equal(rows.length, 4);
  rows[2].archived = true;
  assert.deepEqual(ids(), ['d']);
  assert.equal(tabs.neighbor('d'), undefined);
  tabs.clear();
  assert.deepEqual(ids(), []);
});
