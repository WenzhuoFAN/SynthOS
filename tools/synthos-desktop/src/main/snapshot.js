'use strict';

const fs = require('node:fs/promises');
const { createReadStream, constants, existsSync } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);

const MB = 1024 * 1024;
const IS_WIN = process.platform === 'win32';
const WINDOWS_MAX_PATH = 260;
const DEFAULT_LIMITS = IS_WIN
  ? { maxBytes: 1024 * MB, maxFiles: 10000 }
  : { maxBytes: 2 * 1024 * MB, maxFiles: 20000 };

function toPosixRel(rel) {
  return rel.split(path.sep).join('/');
}

function fromPosixRel(rel) {
  return rel.split('/').join(path.sep);
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

function formatLimitBytes(bytes) {
  if (!Number.isFinite(bytes)) return '无限制';
  const units = [
    ['GiB', 1024 * MB],
    ['MB', MB],
    ['KB', 1024],
    ['B', 1],
  ];
  for (const [unit, size] of units) {
    if (bytes >= size) {
      const value = bytes / size;
      const text = Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
      return `${text} ${unit}`;
    }
  }
  return `${bytes} B`;
}

function limitLabelFor(maxBytes, maxFiles) {
  const bytesText = Number.isFinite(maxBytes) ? formatLimitBytes(maxBytes) : '无限制';
  const filesText = Number.isFinite(maxFiles) ? `${maxFiles} 个文件` : '文件数无限制';
  return `${bytesText} / ${filesText}`;
}

function limitError(maxBytes, maxFiles) {
  return new Error(`工作区超过快照限制，请改选更小的子文件夹（${limitLabelFor(maxBytes, maxFiles)}）`);
}

function translateLongPathError(error, full) {
  if (
    IS_WIN &&
    error &&
    (error.code === 'ENOENT' || error.code === 'ENAMETOOLONG') &&
    typeof full === 'string' &&
    full.length >= WINDOWS_MAX_PATH
  ) {
    const wrapped = new Error(`路径超过 Windows 260 字符限制，请启用长路径支持或选择更浅的文件夹：${full}`, { cause: error });
    wrapped.code = error.code;
    return wrapped;
  }
  return error;
}

function translateFsError(error, fallbackPath) {
  const target = typeof error?.path === 'string' && error.path ? error.path : fallbackPath;
  return translateLongPathError(error, target);
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isLockError(error) {
  return IS_WIN && !!error && (error.code === 'EBUSY' || error.code === 'EPERM');
}

async function retryWindows(operation, retryDelayMs = 200) {
  let lastError;
  for (let attempt = 0; attempt <= 3; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isLockError(error) || attempt === 3) throw error;
      await delay(retryDelayMs);
    }
  }
  throw lastError;
}

async function clearReadonly(full) {
  try {
    const stat = await fs.lstat(full);
    if (stat.isSymbolicLink()) return;
    if (!stat.isDirectory() || IS_WIN) await fs.chmod(full, 0o666).catch(() => {});
  } catch {
    // Missing targets are handled by the following operation.
  }
}

async function removeExisting(full, entry, retryDelayMs) {
  await clearReadonly(full);
  if (entry?.type === 'symlink') {
    if (IS_WIN) {
      if (entry.linkType === 'junction') {
        await retryWindows(() => fs.rmdir(full), retryDelayMs);
        return;
      }
      try {
        await retryWindows(() => fs.unlink(full), retryDelayMs);
        return;
      } catch (error) {
        if (error.code !== 'EISDIR' && error.code !== 'EPERM') throw error;
      }
      await retryWindows(() => fs.rmdir(full), retryDelayMs);
      return;
    }
    await retryWindows(() => fs.unlink(full), retryDelayMs);
    return;
  }
  if (entry?.type === 'directory') {
    await retryWindows(() => fs.rmdir(full), retryDelayMs);
    return;
  }
  await retryWindows(() => fs.unlink(full), retryDelayMs);
}

function keyOf(rel, caseInsensitive) {
  return caseInsensitive ? rel.toLowerCase() : rel;
}

function mapKeys(entries, caseInsensitive) {
  const map = new Map();
  for (const rel of Object.keys(entries)) map.set(keyOf(rel, caseInsensitive), rel);
  return map;
}

function directory(workspace, turnId, root) {
  if (!root || !/^[\w-]+$/.test(turnId)) throw new Error('无效的快照 ID');
  const hash = createHash('sha1').update(path.resolve(workspace)).digest('hex');
  const dest = path.resolve(root, hash, turnId);
  if (inside(path.resolve(workspace), dest)) throw new Error('工作区不能包含快照目录，请选择其他文件夹');
  return dest;
}

function hasSnapshot(workspace, id, root) {
  const folder = directory(workspace, id, root);
  return existsSync(path.join(folder, 'after.json')) && existsSync(path.join(folder, 'before.json'));
}

async function gitTooLarge(workspace) {
  let bytes = 0;
  let exceeded = false;
  const walk = async dir => {
    if (exceeded) return;
    let names;
    try {
      names = await fs.readdir(dir);
    } catch (error) {
      throw translateFsError(error, dir);
    }
    for (const name of names) {
      if (exceeded) break;
      const full = path.join(dir, name);
      let stat;
      try {
        stat = await fs.lstat(full);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw translateFsError(error, full);
      }
      if (stat.isSymbolicLink()) {
        bytes += stat.size;
      } else if (stat.isDirectory()) {
        await walk(full);
      } else {
        bytes += stat.size;
      }
      if (bytes > 500 * MB) {
        exceeded = true;
        break;
      }
    }
  };
  const git = path.join(workspace, '.git');
  let stat;
  try {
    stat = await fs.lstat(git);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw translateFsError(error, git);
  }
  if (stat.isDirectory()) await walk(git);
  return exceeded;
}

async function manifest(workspace, { skipGit = false, maxBytes = Infinity, maxFiles = Infinity } = {}) {
  const entries = Object.create(null);
  let bytes = 0;
  let count = 0;
  async function scan(dir) {
    const fullDir = path.join(workspace, dir);
    let names;
    try {
      names = await fs.readdir(fullDir);
    } catch (error) {
      throw translateFsError(error, fullDir);
    }
    for (const name of names) {
      if (!dir && name === '.git' && skipGit) continue;
      const relDisk = path.join(dir, name);
      const rel = toPosixRel(relDisk);
      const full = path.join(workspace, relDisk);
      let stat;
      try {
        stat = await fs.lstat(full);
      } catch (error) {
        throw translateFsError(error, full);
      }
      const entry = { size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777 };
      entries[rel] = entry;
      if (stat.isDirectory()) {
        entry.type = 'directory';
        await scan(relDisk);
        continue;
      }
      bytes += stat.size;
      if (++count > maxFiles || bytes > maxBytes) throw limitError(maxBytes, maxFiles);
      if (stat.isSymbolicLink()) {
        entry.type = 'symlink';
        try {
          entry.target = await fs.readlink(full);
        } catch (error) {
          throw translateFsError(error, full);
        }
        if (IS_WIN) {
          try {
            const targetStat = await fs.stat(full);
            if (targetStat.isDirectory()) entry.linkType = 'junction';
          } catch {
            // Dangling or inaccessible link targets are kept as plain symlinks.
          }
        }
      } else if (stat.isFile()) {
        entry.type = 'file';
        if (stat.size <= 50 * MB) {
          const digest = createHash('sha256');
          try {
            for await (const chunk of createReadStream(full)) digest.update(chunk);
          } catch (error) {
            throw translateFsError(error, full);
          }
          entry.sha256 = digest.digest('hex');
        }
      } else {
        throw new Error('工作区包含不支持的特殊文件：' + rel);
      }
    }
  }
  await scan('');
  return entries;
}

function same(a, b) {
  if (!a || !b) return a === b;
  if (a.type !== b.type || a.mode !== b.mode) return false;
  if (a.type === 'directory') return true;
  if (a.type === 'symlink') return a.target === b.target;
  return a.size === b.size && (a.sha256 !== undefined ? a.sha256 === b.sha256 : a.mtimeMs === b.mtimeMs);
}

function diff(before, after, { caseInsensitive = IS_WIN } = {}) {
  const added = [];
  const modified = [];
  const deleted = [];
  const beforeMap = mapKeys(before, caseInsensitive);
  const afterMap = mapKeys(after, caseInsensitive);
  for (const rel of Object.keys(after)) {
    const key = keyOf(rel, caseInsensitive);
    const beforeRel = beforeMap.get(key);
    if (beforeRel === undefined) added.push(rel);
    else if (beforeRel !== rel || !same(before[beforeRel], after[rel])) modified.push(rel);
  }
  for (const rel of Object.keys(before)) {
    const key = keyOf(rel, caseInsensitive);
    if (!afterMap.has(key)) deleted.push(rel);
  }
  return { added: added.sort(), modified: modified.sort(), deleted: deleted.sort() };
}

async function copyTree(source, dest, skipGit) {
  try {
    await fs.mkdir(dest, { mode: 0o700 });
  } catch (error) {
    throw translateFsError(error, dest);
  }
  let names;
  try {
    names = await fs.readdir(source);
  } catch (error) {
    throw translateFsError(error, source);
  }
  for (const name of names) {
    if (skipGit && name === '.git') continue;
    const src = path.join(source, name);
    const dst = path.join(dest, name);
    if (process.platform === 'darwin') {
      try {
        await exec('/bin/cp', ['-c', '-p', '-R', '-P', src, dst]);
        continue;
      } catch {
        await fs.rm(dst, { recursive: true, force: true });
      }
    }
    try {
      await fs.cp(src, dst, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    } catch (error) {
      throw translateFsError(error, dst);
    }
  }
}

async function prune(dest, keep = 10) {
  if (!Number.isInteger(keep) || keep < 1 || keep > 50) keep = 10;
  const folder = path.dirname(dest);
  const dirs = [];
  for (const name of await fs.readdir(folder)) {
    const file = path.join(folder, name);
    const stat = await fs.stat(file);
    if (stat.isDirectory()) dirs.push({ file, time: file === dest ? Infinity : stat.mtimeMs });
  }
  dirs.sort((a, b) => b.time - a.time);
  for (const old of dirs.slice(keep)) await fs.rm(old.file, { recursive: true, force: true });
}

async function takeSnapshot(workspace, turnId, { root, caseInsensitive = IS_WIN, keep, ...limits } = {}) {
  const dest = directory(workspace, turnId, root);
  const skipGit = await gitTooLarge(workspace);
  const maxBytes = limits.maxBytes ?? DEFAULT_LIMITS.maxBytes;
  const maxFiles = limits.maxFiles ?? DEFAULT_LIMITS.maxFiles;
  const options = { ...DEFAULT_LIMITS, ...limits, maxBytes, maxFiles, skipGit };
  const before = await manifest(workspace, options);
  try {
    await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    await fs.mkdir(dest, { mode: 0o700 });
  } catch (error) {
    throw translateFsError(error, dest);
  }
  try {
    await copyTree(workspace, path.join(dest, 'files'), skipGit);
    const copied = await manifest(path.join(dest, 'files'), options);
    const changes = diff(before, copied, { caseInsensitive });
    const liveChanges = diff(before, await manifest(workspace, options), { caseInsensitive });
    if (Object.values(liveChanges).some(list => list.length) || changes.added.length || changes.modified.length || changes.deleted.length) throw new Error('创建快照时工作区发生变化，请重试');
    const beforeFile = path.join(dest, 'before.json');
    try {
      await fs.writeFile(beforeFile, JSON.stringify({ skipGit, entries: before }), { mode: 0o600 });
    } catch (error) {
      throw translateFsError(error, beforeFile);
    }
  } catch (error) {
    await fs.rm(dest, { recursive: true, force: true });
    throw error;
  }
  await prune(dest, keep);
  return { turnId };
}

async function readManifest(dest, file) {
  const filePath = path.join(dest, file + '.json');
  let raw;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    throw translateFsError(error, filePath);
  }
  const data = JSON.parse(raw);
  if (file === 'before') {
    data.entries = Object.assign(Object.create(null), data.entries);
    return data;
  }
  return Object.assign(Object.create(null), data);
}

async function diffSnapshot(workspace, turnId, { root, caseInsensitive = IS_WIN } = {}) {
  const dest = directory(workspace, turnId, root);
  const { entries, skipGit } = await readManifest(dest, 'before');
  return diff(entries, await manifest(workspace, { skipGit }), { caseInsensitive });
}

async function finishSnapshot(workspace, turnId, { root, caseInsensitive = IS_WIN, keep } = {}) {
  const dest = directory(workspace, turnId, root);
  const { entries, skipGit } = await readManifest(dest, 'before');
  const after = await manifest(workspace, { skipGit });
  const afterFile = path.join(dest, 'after.json');
  try {
    await fs.writeFile(afterFile, JSON.stringify(after), { mode: 0o600 });
  } catch (error) {
    throw translateFsError(error, afterFile);
  }
  await prune(dest, keep);
  return diff(entries, after, { caseInsensitive });
}

async function renameSnapshot(workspace, from, to, { root }) {
  await fs.rename(directory(workspace, from, root), directory(workspace, to, root));
}

async function targetParentsSafe(workspace, realWorkspace, rel) {
  const segments = rel.split('/');
  if (
    !rel ||
    rel.startsWith('/') ||
    (IS_WIN && (rel.includes('\\') || /^[A-Za-z]:/.test(rel))) ||
    segments.some(segment => !segment || segment === '.' || segment === '..')
  ) {
    return false;
  }
  let currentFull = workspace;
  for (let i = 0; i < segments.length - 1; i++) {
    currentFull = path.join(currentFull, segments[i]);
    let stat;
    try {
      stat = await fs.lstat(currentFull);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return true;
      throw translateFsError(error, currentFull);
    }
    if (stat.isSymbolicLink()) return false;
    let real;
    try {
      real = await fs.realpath(currentFull);
    } catch (error) {
      if (error.code === 'ENOENT') return true;
      throw translateFsError(error, currentFull);
    }
    if (!inside(realWorkspace, real)) return false;
  }
  return true;
}

async function targetSafeForWrite(workspace, realWorkspace, rel) {
  if (!(await targetParentsSafe(workspace, realWorkspace, rel))) return false;
  const full = path.join(workspace, fromPosixRel(rel));
  let stat;
  try {
    stat = await fs.lstat(full);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return true;
    throw translateFsError(error, full);
  }
  if (stat.isSymbolicLink()) return false;
  return true;
}

async function restoreSnapshot(workspace, turnId, { root, caseInsensitive = IS_WIN, retryDelayMs = 200 } = {}) {
  const dest = directory(workspace, turnId, root);
  const { entries: before, skipGit } = await readManifest(dest, 'before');
  const after = await readManifest(dest, 'after');
  const current = await manifest(workspace, { skipGit });
  const changes = diff(before, after, { caseInsensitive });
  const beforeMap = mapKeys(before, caseInsensitive);
  const afterMap = mapKeys(after, caseInsensitive);
  const currentMap = mapKeys(current, caseInsensitive);
  const touched = new Set();
  for (const rel of changes.added) touched.add(keyOf(rel, caseInsensitive));
  for (const rel of changes.modified) touched.add(keyOf(rel, caseInsensitive));
  for (const rel of changes.deleted) touched.add(keyOf(rel, caseInsensitive));
  const affected = new Set(touched);
  for (const key of touched) {
    const afterRel = afterMap.get(key);
    const beforeRel = beforeMap.get(key);
    const afterEntry = afterRel !== undefined ? after[afterRel] : undefined;
    const beforeEntry = beforeRel !== undefined ? before[beforeRel] : undefined;
    if (afterEntry?.type === 'directory' && beforeEntry?.type !== 'directory') {
      for (const name of Object.keys(current)) {
        if (keyOf(name, caseInsensitive).startsWith(key + '/')) affected.add(keyOf(name, caseInsensitive));
      }
    }
    for (let parent = path.posix.dirname(key); parent !== '.' && parent !== '/' && parent !== ''; parent = path.posix.dirname(parent)) {
      affected.add(parent);
    }
  }
  const displayCurrent = key => currentMap.get(key) ?? afterMap.get(key) ?? beforeMap.get(key) ?? key;
  const conflicts = [];
  for (const key of [...affected].sort()) {
    const afterRel = afterMap.get(key);
    const currentRel = currentMap.get(key);
    const afterEntry = afterRel !== undefined ? after[afterRel] : undefined;
    const currentEntry = currentRel !== undefined ? current[currentRel] : undefined;
    if (!same(afterEntry, currentEntry)) conflicts.push(displayCurrent(key));
  }
  if (conflicts.length) return { restored: false, conflicts: conflicts.sort() };

  const realWorkspace = await fs.realpath(workspace);
  const touchedKeys = [...touched].sort((a, b) => {
    const depth = b.split('/').length - a.split('/').length;
    return depth !== 0 ? depth : a.localeCompare(b);
  });
  const failurePaths = new Set();
  const failedKeys = new Set();
  const markFailure = (key, rel) => {
    failedKeys.add(key);
    failurePaths.add(rel ?? displayCurrent(key));
  };
  const hasFailedAncestor = key => {
    for (let parent = path.posix.dirname(key); parent !== '.' && parent !== '/' && parent !== ''; parent = path.posix.dirname(parent)) {
      if (failedKeys.has(parent)) return true;
    }
    return false;
  };

  for (const key of touchedKeys) {
    const currentRel = currentMap.get(key);
    const beforeRel = beforeMap.get(key);
    const now = currentRel !== undefined ? current[currentRel] : undefined;
    const from = beforeRel !== undefined ? before[beforeRel] : undefined;
    if (!now) continue;
    if (!(!from || from.type !== now.type || now.type !== 'directory')) continue;
    const full = path.join(workspace, fromPosixRel(currentRel));
    let safe;
    try {
      safe = await targetParentsSafe(workspace, realWorkspace, currentRel);
    } catch (error) {
      throw translateFsError(error, full);
    }
    if (!safe) {
      markFailure(key, currentRel);
      continue;
    }
    try {
      await removeExisting(full, now, retryDelayMs);
    } catch (error) {
      const translated = translateFsError(error, full);
      if (isLockError(translated)) {
        markFailure(key, currentRel);
        continue;
      }
      throw translated;
    }
  }

  const creationKeys = [...touchedKeys].reverse();
  for (const key of creationKeys) {
    const beforeRel = beforeMap.get(key);
    if (beforeRel === undefined) continue;
    const entry = before[beforeRel];
    if (failedKeys.has(key)) continue;
    if (hasFailedAncestor(key)) {
      markFailure(key, beforeRel);
      continue;
    }
    const full = path.join(workspace, fromPosixRel(beforeRel));
    let safe;
    try {
      safe = await targetSafeForWrite(workspace, realWorkspace, beforeRel);
    } catch (error) {
      throw translateFsError(error, full);
    }
    if (!safe) {
      markFailure(key, beforeRel);
      continue;
    }
    try {
      if (entry.type === 'directory') {
        await retryWindows(() => fs.mkdir(full, { recursive: true }), retryDelayMs);
        await retryWindows(() => fs.chmod(full, entry.mode), retryDelayMs);
      } else if (entry.type === 'symlink') {
        await clearReadonly(full);
        if (entry.linkType) {
          await retryWindows(() => fs.symlink(entry.target, full, entry.linkType), retryDelayMs);
        } else {
          await retryWindows(() => fs.symlink(entry.target, full), retryDelayMs);
        }
      } else {
        await clearReadonly(full);
        const source = path.join(dest, 'files', fromPosixRel(beforeRel));
        await retryWindows(() => fs.copyFile(source, full, constants.COPYFILE_FICLONE), retryDelayMs);
        await retryWindows(() => fs.chmod(full, entry.mode), retryDelayMs);
        await retryWindows(() => fs.utimes(full, new Date(entry.mtimeMs), new Date(entry.mtimeMs)), retryDelayMs);
      }
    } catch (error) {
      const translated = translateFsError(error, typeof error?.path === 'string' ? error.path : full);
      if (isLockError(translated)) {
        markFailure(key, beforeRel);
        continue;
      }
      throw translated;
    }
  }
  const failed = [...failurePaths].sort();
  return { restored: failed.length === 0, conflicts: failed };
}

async function estimateWorkspaceSize(workspace, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_LIMITS.maxBytes;
  const maxFiles = options.maxFiles ?? DEFAULT_LIMITS.maxFiles;
  const skipGit = await gitTooLarge(workspace);
  let bytes = 0;
  let files = 0;
  async function walk(dir) {
    const fullDir = path.join(workspace, dir);
    let names;
    try {
      names = await fs.readdir(fullDir);
    } catch (error) {
      throw translateFsError(error, fullDir);
    }
    for (const name of names) {
      if (!dir && name === '.git' && skipGit) continue;
      const relDisk = path.join(dir, name);
      const full = path.join(workspace, relDisk);
      let stat;
      try {
        stat = await fs.lstat(full);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw translateFsError(error, full);
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        await walk(relDisk);
        continue;
      }
      if (stat.isFile()) {
        files += 1;
        bytes += stat.size;
      }
    }
  }
  await walk('');
  return {
    bytes,
    files,
    exceedsLimit: bytes > maxBytes || files > maxFiles,
    limitLabel: limitLabelFor(maxBytes, maxFiles),
  };
}

module.exports = {
  takeSnapshot,
  hasSnapshot,
  diffSnapshot,
  finishSnapshot,
  renameSnapshot,
  restoreSnapshot,
  estimateWorkspaceSize,
  diff,
  DEFAULT_LIMITS,
};
