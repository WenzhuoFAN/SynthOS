'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { estimateWorkspaceSize } = require('./snapshot');

const DEFAULT_WORKSPACE_DIR_NAME = 'SynthOS Workspace';
const DEFAULT_MAX_FILE_BYTES = 200 * 1024 * 1024;
const DEFAULT_MAX_BATCH_FILES = 20;
const WINDOWS_MAX_PATH = 260;
const WINDOWS_RESERVED_NAMES = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

function pad2(value) {
  return String(value).padStart(2, '0');
}

function toPosixRel(rel) {
  return rel.split(path.sep).join('/');
}

function formatSessionName(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return `session-${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

function createDefaultSessionDir(rootDir, { now = new Date() } = {}) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw new Error('默认工作区根目录无效');
  }
  fs.mkdirSync(rootDir, { recursive: true });
  const base = formatSessionName(now);
  for (let attempt = 1; attempt <= 999; attempt++) {
    const name = attempt === 1 ? base : `${base}-${attempt}`;
    const candidate = path.join(rootDir, name);
    try {
      fs.mkdirSync(candidate);
      return fs.realpathSync(candidate);
    } catch (error) {
      if (error && error.code === 'EEXIST') continue;
      throw error;
    }
  }
  throw new Error('无法创建默认会话工作区，请稍后重试');
}

function isDirectoryEmpty(dir) {
  if (typeof dir !== 'string' || !dir) return true;
  try {
    return fs.readdirSync(dir).length === 0;
  } catch {
    return true;
  }
}

function isInsideDir(parentReal, childReal, platform = process.platform) {
  const a = platform === 'win32' ? parentReal.toLowerCase() : parentReal;
  const b = platform === 'win32' ? childReal.toLowerCase() : childReal;
  const rel = path.relative(a, b);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

function sanitizeImportFileName(rawName) {
  if (typeof rawName !== 'string') throw new Error('无效的文件名');
  const base = rawName.split(/[\\/]/).pop() || '';
  // Strip Alternate Data Stream suffixes and characters disallowed on Windows/macOS.
  const withoutAds = base.split(':')[0];
  let cleaned = withoutAds
    .replace(/[\x00-\x1f<>:"/\\|?*]/g, '_')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('无效的文件名，无法导入');
  }
  const ext = path.extname(cleaned);
  const stem = ext ? cleaned.slice(0, -ext.length) : cleaned;
  const stemTrimmed = stem.replace(/[. ]+$/g, '');
  if (!stemTrimmed && !ext) {
    throw new Error('无效的文件名，无法导入');
  }
  if (WINDOWS_RESERVED_NAMES.test(stemTrimmed)) {
    cleaned = '_' + cleaned;
  }
  return cleaned;
}

function splitNameParts(filename) {
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  return { stem, ext };
}

function validateWorkspaceRelativePath(workspaceDir, relativePath, { platform = process.platform } = {}) {
  if (typeof workspaceDir !== 'string' || !workspaceDir) {
    throw new Error('请先选择工作文件夹');
  }
  if (typeof relativePath !== 'string' || !relativePath.trim()) {
    throw new Error('无效的文件路径');
  }
  const raw = relativePath.trim();
  if (
    raw.includes('\0') ||
    raw.startsWith('/') ||
    raw.startsWith('\\') ||
    /^[A-Za-z]:/.test(raw) ||
    path.isAbsolute(raw)
  ) {
    throw new Error('附件路径必须位于当前工作区内');
  }
  const segments = raw.split(/[\\/]+/).filter(Boolean);
  if (!segments.length || segments.some(seg => seg === '.' || seg === '..')) {
    throw new Error('附件路径必须位于当前工作区内');
  }
  const workspaceRoot = fs.realpathSync(workspaceDir);
  const candidate = path.resolve(workspaceRoot, ...segments);
  if (!isInsideDir(workspaceRoot, candidate, platform) || candidate === workspaceRoot) {
    throw new Error('附件路径超出当前工作区范围');
  }
  let lstat;
  try {
    lstat = fs.lstatSync(candidate);
  } catch {
    throw new Error(`工作区内不存在文件：${raw}`);
  }
  if (lstat.isSymbolicLink()) {
    throw new Error('不支持访问指向外部的符号链接文件');
  }
  const targetReal = fs.realpathSync(candidate);
  if (!isInsideDir(workspaceRoot, targetReal, platform) || targetReal === workspaceRoot) {
    throw new Error('附件路径超出当前工作区范围');
  }
  return {
    absPath: targetReal,
    relativePath: toPosixRel(path.relative(workspaceRoot, targetReal))
  };
}

function resolveRevealTarget(workspaceDir, relativePath, { platform = process.platform } = {}) {
  if (typeof workspaceDir !== 'string' || !workspaceDir) {
    throw new Error('请先选择工作文件夹');
  }
  const workspaceRoot = fs.realpathSync(workspaceDir);
  if (relativePath === undefined || relativePath === null || String(relativePath).trim() === '') {
    return workspaceRoot;
  }
  return validateWorkspaceRelativePath(workspaceRoot, String(relativePath), { platform }).absPath;
}

async function copyFilesIntoWorkspace(
  workspaceDir,
  sourcePaths,
  {
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    maxBatchFiles = DEFAULT_MAX_BATCH_FILES,
    maxWorkspaceBytes,
    maxWorkspaceFiles,
    gitWorkspace = false,
    platform = process.platform
  } = {}
) {
  if (typeof workspaceDir !== 'string' || !workspaceDir) {
    throw new Error('工作区尚未初始化');
  }
  const workspaceRoot = await fsp.realpath(workspaceDir);
  const rootStat = await fsp.stat(workspaceRoot);
  if (!rootStat.isDirectory()) {
    throw new Error('工作区目录无效');
  }
  if (!Array.isArray(sourcePaths) || sourcePaths.length === 0) {
    throw new Error('请选择要添加的文件');
  }
  if (sourcePaths.length > maxBatchFiles) {
    throw new Error(`单次最多添加 ${maxBatchFiles} 个文件`);
  }

  const estimate = gitWorkspace
    ? { bytes: 0, files: 0, maxBytes: Infinity, maxFiles: Infinity }
    : await estimateWorkspaceSize(workspaceRoot, {
      ...(maxWorkspaceBytes !== undefined ? { maxBytes: maxWorkspaceBytes } : {}),
      ...(maxWorkspaceFiles !== undefined ? { maxFiles: maxWorkspaceFiles } : {})
    });
  if (estimate.exceedsLimit) {
    throw new Error(`工作区超过快照限制（${estimate.limitLabel}），无法继续添加文件`);
  }

  const existingEntries = await fsp.readdir(workspaceRoot);
  const usedNames = new Set(existingEntries.map(entry => entry.toLowerCase()));
  let totalBytes = estimate.bytes;
  let totalFiles = estimate.files;
  const imported = [];

  for (const rawSrc of sourcePaths) {
    if (typeof rawSrc !== 'string' || !rawSrc.trim()) {
      throw new Error('未能读取拖入的本地文件路径');
    }
    const src = rawSrc.trim();
    let lstat;
    try {
      lstat = await fsp.lstat(src);
    } catch {
      throw new Error(`无法读取文件：${path.basename(src) || src}`);
    }
    if (lstat.isSymbolicLink()) {
      throw new Error(`暂不支持拖入符号链接或快捷方式：${path.basename(src)}`);
    }
    if (lstat.isDirectory()) {
      throw new Error('仅支持拖入普通文件，暂不支持文件夹（如需处理整个文件夹，请切换到该文件夹）');
    }
    if (!lstat.isFile()) {
      throw new Error(`仅支持拖入普通文件：${path.basename(src)}`);
    }
    if (lstat.size > maxFileBytes) {
      const limitMb = Math.round(maxFileBytes / (1024 * 1024));
      throw new Error(`文件过大（超过 ${limitMb} MB 上限）：${path.basename(src)}`);
    }

    const srcReal = await fsp.realpath(src);
    if (isInsideDir(workspaceRoot, srcReal, platform) && srcReal !== workspaceRoot) {
      const rel = toPosixRel(path.relative(workspaceRoot, srcReal));
      imported.push({
        name: path.basename(srcReal),
        relativePath: rel,
        size: lstat.size,
        copied: false
      });
      continue;
    }

    if (totalBytes + lstat.size > estimate.maxBytes || totalFiles + 1 > estimate.maxFiles) {
      throw new Error(`添加文件后将超过工作区快照限制（${estimate.limitLabel}）`);
    }

    const sanitized = sanitizeImportFileName(path.basename(srcReal));
    const { stem, ext } = splitNameParts(sanitized);
    let copiedName = null;
    for (let index = 0; index <= 999; index++) {
      const candidateName = index === 0 ? sanitized : `${stem} (${index})${ext}`;
      if (usedNames.has(candidateName.toLowerCase())) continue;
      const destPath = path.join(workspaceRoot, candidateName);
      if (platform === 'win32' && destPath.length >= WINDOWS_MAX_PATH) {
        throw new Error(`目标文件路径超过 Windows ${WINDOWS_MAX_PATH} 字符限制，请缩短文件名后重试`);
      }
      try {
        await fsp.copyFile(srcReal, destPath, fs.constants.COPYFILE_EXCL);
        copiedName = candidateName;
        usedNames.add(candidateName.toLowerCase());
        break;
      } catch (error) {
        if (error && error.code === 'EEXIST') {
          usedNames.add(candidateName.toLowerCase());
          continue;
        }
        throw error;
      }
    }
    if (!copiedName) {
      throw new Error(`工作区内同名文件过多，无法导入：${sanitized}`);
    }
    totalBytes += lstat.size;
    totalFiles += 1;
    imported.push({
      name: copiedName,
      relativePath: toPosixRel(copiedName),
      size: lstat.size,
      copied: true
    });
  }

  return imported;
}

module.exports = {
  DEFAULT_WORKSPACE_DIR_NAME,
  WINDOWS_RESERVED_NAMES,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_BATCH_FILES,
  formatSessionName,
  createDefaultSessionDir,
  isDirectoryEmpty,
  isInsideDir,
  sanitizeImportFileName,
  validateWorkspaceRelativePath,
  resolveRevealTarget,
  copyFilesIntoWorkspace
};
