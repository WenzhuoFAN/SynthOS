'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProjects, MAX_PROJECTS } = require('../src/main/projects');

function setup() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sd-projects-')));
  let clock = 1000;
  const projects = createProjects({ file: path.join(base, 'data', 'projects.json'), now: () => ++clock });
  const dir = name => { const p = path.join(base, name); fs.mkdirSync(p, { recursive: true }); return p; };
  return { base, projects, dir };
}

test('touch keeps most recent first, dedupes and caps the list', () => {
  const { projects, dir } = setup();
  const a = dir('a'), b = dir('b');
  projects.touch(a); projects.touch(b); projects.touch(a);
  assert.deepEqual(projects.list().map(p => p.name), ['a', 'b']);
  for (let i = 0; i < MAX_PROJECTS + 3; i++) projects.touch(dir('p' + i));
  const list = projects.list();
  assert.equal(list.length, MAX_PROJECTS);
  assert.equal(list[0].name, 'p' + (MAX_PROJECTS + 2));
  assert.ok(list.every(p => p.missing === false && p.lastUsedAt > 0));
});

test('missing folders are flagged, find is exact and remove persists', () => {
  const { base, projects, dir } = setup();
  const a = dir('a'), gone = dir('gone');
  projects.touch(a); projects.touch(gone);
  fs.rmSync(gone, { recursive: true });
  assert.equal(projects.list().find(p => p.name === 'gone').missing, true);
  assert.equal(projects.find(a).path, a);
  assert.equal(projects.find(a + path.sep + '..'), null);
  assert.equal(projects.find(42), null);
  projects.remove(gone);
  const reopened = createProjects({ file: path.join(base, 'data', 'projects.json') });
  assert.deepEqual(reopened.list().map(p => p.path), [a]);
});

test('corrupt or hostile storage files are ignored', () => {
  const { base, projects } = setup();
  const file = path.join(base, 'data', 'projects.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{not json');
  assert.deepEqual(projects.list(), []);
  fs.writeFileSync(file, JSON.stringify([{ path: 'relative/path' }, { nope: 1 }, null, { path: base, lastUsedAt: 'x' }]));
  assert.deepEqual(projects.list().map(p => [p.path, p.lastUsedAt]), [[base, 0]]);
});

test('persistent project tree retains older folders so open threads and scheduled targets remain reachable', t => {
  const { base, dir } = setup();
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const options = { file: path.join(base, 'tree.json'), retainAll: true };
  const projects = createProjects(options);
  const first = dir('first');
  projects.touch(first);
  for (let i = 0; i < MAX_PROJECTS + 3; i++) projects.touch(dir('added-' + i));
  const restored = createProjects(options);
  assert.ok(restored.find(first));
  restored.remove(first);
  assert.equal(restored.find(first), null);
});
