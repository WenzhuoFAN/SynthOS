'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSkills } = require('../src/main/skills');

function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synth-skills-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), cwd = path.join(root, 'project');
  fs.mkdirSync(home);
  fs.mkdirSync(cwd);
  const file = path.join(root, 'state.json');
  const skills = createSkills({ home, file });
  const write = (dir, text) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), text);
  };
  return { home, cwd, skills, file, write };
}

test('skills prefer enabled project instructions over the user library and survive restart', async t => {
  const { home, cwd, skills, file, write } = setup(t);
  write(path.join(home, '.codex/skills/report'), '---\nname: report\ndescription: "Summarize data"\n---\nUser template');
  write(path.join(cwd, '.synthos/skills/report'), '---\r\nname: report\r\ndescription: |\r\n  Project only\r\n---\r\nProject template');
  const list = await skills.list(cwd);
  assert.equal(list.length, 2);
  const project = list.find(s => s.scope === 'project');
  assert.equal(project.description, 'Project only');
  assert.equal(project.available, true);
  assert.equal(list.find(s => s.scope === 'user').available, false);
  const text = await skills.expand(cwd, '/report 2026');
  assert.match(text, /Project template/);
  assert.match(text, /2026/);
  assert.doesNotMatch(text, /User template/);
  await skills.toggle(cwd, project.id, false);
  const reopened = createSkills({ home, file });
  assert.match(await reopened.expand(cwd, '/report'), /User template/);
  assert.equal(await reopened.expand(cwd, 'Please run /report'), 'Please run /report');
  const user = (await reopened.list(cwd)).find(s => s.scope === 'user');
  await reopened.toggle(cwd, user.id, false);
  await assert.rejects(reopened.expand(cwd, '/report'), /禁用|启用/);
});

test('skill creation is exclusive, does not follow links or allow traversal, and built-ins cannot be shadowed', async t => {
  const { cwd, home, skills, write } = setup(t);
  const item = await skills.create(cwd, { scope: 'project', name: 'release-note', description: '生成版本说明', body: '按功能分组。' });
  assert.equal(item.name, 'release-note');
  assert.equal((await skills.read(cwd, item.id)).body, '按功能分组。');
  await assert.rejects(skills.create(cwd, { scope: 'project', name: 'release-note' }), /存在/);
  for (const name of ['../outside', 'review', 'clear', 'compact', 'CON', 'bad\nname']) {
    await assert.rejects(skills.create(cwd, { name, scope: 'user' }), /名称/);
  }
  write(path.join(home, 'external'), '# secret');
  fs.symlinkSync(path.join(home, 'external'), path.join(cwd, '.synthos/skills/linked'), 'junction');
  fs.symlinkSync(path.join(home, 'external'), path.join(home, '.synthos'), 'junction');
  await assert.rejects(skills.create(cwd, { name: 'write', scope: 'user' }), /链接|目录/);
  assert.equal((await skills.list(cwd)).length, 1);
  await assert.rejects(skills.read(cwd, '../external'), /不存在|无效/);
  assert.equal(await skills.expand(cwd, '/review'), '/review');
});
