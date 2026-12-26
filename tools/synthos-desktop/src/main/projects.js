'use strict';

// Recent project folders shown in the sidebar 「项目」 group. Pure Node so it can be unit tested.
const fs = require('node:fs');
const path = require('node:path');

const MAX_PROJECTS = 8;

function canonical(folder, platform = process.platform) {
  let resolved = path.resolve(folder);
  try { resolved = fs.realpathSync.native(resolved); } catch { /* keep the resolved path for missing folders */ }
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function createProjects({ file, platform = process.platform, now = () => Date.now(), retainAll = false }) {
  // An explicitly added project can own running threads and scheduled tasks.
  const limit = retainAll ? Infinity : MAX_PROJECTS;
  function read() {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(data)) return [];
      return data.filter(item => item && typeof item.path === 'string' && path.isAbsolute(item.path))
        .map(item => ({ path: item.path, name: path.basename(item.path) || item.path,
          lastUsedAt: Number.isFinite(item.lastUsedAt) ? item.lastUsedAt : 0 }))
        .slice(0, limit);
    } catch {
      return [];
    }
  }

  function write(list) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(list), { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  function list() {
    return read().map(item => ({ ...item, missing: !fs.existsSync(item.path) }));
  }

  function touch(folder) {
    const key = canonical(folder, platform);
    const entry = { path: path.resolve(folder), name: path.basename(path.resolve(folder)) || folder, lastUsedAt: now() };
    const rest = read().filter(item => canonical(item.path, platform) !== key);
    write([entry, ...rest].slice(0, limit));
    return list();
  }

  // Exact match against the stored list: the renderer can only pick folders it was shown.
  function find(folder) {
    if (typeof folder !== 'string') return null;
    return read().find(item => item.path === folder) || null;
  }

  function remove(folder) {
    write(read().filter(item => item.path !== folder));
    return list();
  }

  return { list, touch, find, remove };
}

module.exports = { createProjects, MAX_PROJECTS };
