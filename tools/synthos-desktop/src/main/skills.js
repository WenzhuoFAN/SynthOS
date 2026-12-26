'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readJson, saveJson } = require('./storage');
const { WINDOWS_RESERVED_NAMES } = require('./workspace');

const MAX_BYTES = 96 * 1024;
const builtins = new Set(['clear', 'compact', 'review']);
const validName = name => typeof name === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,63}$/u.test(name) &&
  !builtins.has(name.toLowerCase()) && !WINDOWS_RESERVED_NAMES.test(name);

function parseSkill(text, fallback) {
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const header = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(src);
  const body = src.slice(header?.[0].length || 0).trim();
  const field = key => {
    const line = header?.[1].split('\n') || [];
    const i = line.findIndex(s => s.startsWith(key + ':'));
    if (i < 0) return '';
    let value = line[i].slice(key.length + 1).trim();
    if (/^[|>][-+]?$/.test(value)) {
      const lines = [];
      for (let j = i + 1; j < line.length && /^\s/.test(line[j]); j++) lines.push(line[j].trim());
      value = lines.join(' ');
    }
    if (value.startsWith('"')) {
      try { return JSON.parse(value); } catch { /* Also support unescaped quotes. */ }
    }
    return value.replace(/^(['"])(.*)\1$/, '$2');
  };
  const name = field('name');
  return { name: validName(name) ? name : fallback, body,
    description: (field('description') || body.split('\n')[0] || '本地技能').slice(0, 300) };
}

async function directory(base, parts, create = false) {
  let dir = base;
  for (const part of parts) {
    dir = path.join(dir, part);
    if (create) {
      try { await fs.mkdir(dir, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const stat = await fs.lstat(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('技能目录不能使用符号链接');
  }
  return dir;
}

function createSkills({ home, file }) {
  const disabled = new Set(readJson(file, []));
  const roots = cwd => [
    [cwd, '.synthos', 'project'], [cwd, '.codex', 'project'], [cwd, '.agents', 'project'],
    [home, '.synthos', 'user'], [home, '.codex', 'user']
  ];
  async function scan(cwd) {
    const result = [], active = new Set(), seen = new Set();
    for (const [base, folder, scope] of roots(cwd)) {
      if (!base) continue;
      const root = await directory(base, [folder, 'skills']).catch(() => null);
      if (!root || seen.has(root)) continue;
      seen.add(root);
      const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
        const filename = path.join(root, entry.name, 'SKILL.md');
        try {
          const stat = await fs.lstat(filename);
          if (!stat.isFile() || stat.size > MAX_BYTES) continue;
          const parsed = parseSkill(await fs.readFile(filename, 'utf8'), entry.name);
          if (!validName(parsed.name) || !parsed.body) continue;
          const id = createHash('sha256').update(filename).digest('hex').slice(0, 24);
          const enabled = !disabled.has(id);
          const available = enabled && !active.has(parsed.name);
          if (available) active.add(parsed.name);
          result.push({ ...parsed, scope, id, path: filename, enabled, available });
        } catch { /* A missing or unreadable entry must not hide the rest of the library. */ }
      }
    }
    return result;
  }
  async function list(cwd) { return (await scan(cwd)).map(({ body, ...item }) => item); }
  async function read(cwd, id) {
    const item = (await scan(cwd)).find(s => s.id === id);
    if (!item) throw new Error('技能不存在，请刷新列表');
    return item;
  }
  async function toggle(cwd, id, enabled) {
    await read(cwd, id);
    if (typeof enabled !== 'boolean') throw new Error('无效的技能状态');
    if (enabled) disabled.delete(id);
    else disabled.add(id);
    saveJson(file, [...disabled]);
    return list(cwd);
  }
  async function create(cwd, { scope, name, description, body }) {
    if (!validName(name)) throw new Error('技能名称需为 1 至 64 个字母、数字、中文、下划线或短横线，不能使用保留名称');
    const base = scope === 'user' ? home : scope === 'project' ? cwd : null;
    if (!base) throw new Error('请选择技能范围');
    const desc = String(description || '自定义技能 ' + name).trim().slice(0, 300);
    const instructions = String(body || '请先阅读相关文件，明确目标和约束。完成任务后说明改动和验证结果。').trim();
    const content = '---\nname: ' + name + '\ndescription: ' + JSON.stringify(desc) + '\n---\n\n' + instructions + '\n';
    if (!instructions || Buffer.byteLength(content) > MAX_BYTES) throw new Error('技能正文不能为空或超过 96 KiB');
    const parent = await directory(base, ['.synthos', 'skills', name], true);
    const filename = path.join(parent, 'SKILL.md');
    try { await fs.writeFile(filename, content, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code === 'EEXIST') throw new Error('该技能已经存在'); throw error; }
    return (await list(cwd)).find(s => s.path === filename);
  }
  async function expand(cwd, text) {
    const match = /^\/([^\s/]+)(?:\s+|$)/.exec(text);
    if (!match || builtins.has(match[1])) return text;
    const matches = (await scan(cwd)).filter(s => s.name === match[1]);
    if (!matches.length) return text;
    const chosen = matches.find(s => s.available);
    if (!chosen) throw new Error('此技能已禁用，请先在技能页启用');
    return '[本次调用技能 /' + chosen.name + ']\n' + chosen.body + '\n\n[用户任务]\n' + text.slice(match[0].length);
  }
  return { list, read, create, toggle, expand };
}

module.exports = { createSkills };
