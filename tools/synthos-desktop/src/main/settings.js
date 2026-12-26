'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJson, saveJson } = require('./storage');
const { MODELS, EFFORTS, READ_ONLY } = require('./policy');

const THEMES = ['system', 'light', 'dark'];
const PERMISSION_MODES = ['ask', 'auto', 'full'];
const defaults = {
  language: 'zh-CN', defaultOpen: 'auto', theme: 'system', compact: false, fontSize: 14,
  model: MODELS[0], effort: 'medium', permissionMode: 'auto',
  allowCommands: [], riskCommands: [], snapshots: 10, cleanupMerged: false,
  defaultWorkspaceRoot: null, worktreeRoot: null
};
const oneOf = values => value => values.includes(value);
const integer = (low, high) => value => Number.isInteger(value) && value >= low && value <= high;
const bool = value => typeof value === 'boolean';
const validators = {
  language: oneOf(['system', 'zh-CN', 'en']), defaultOpen: oneOf(['auto', 'vscode', 'cursor', 'terminal', 'folder']),
  theme: oneOf(THEMES), compact: bool, fontSize: integer(12, 20),
  effort: oneOf(EFFORTS), permissionMode: oneOf(PERMISSION_MODES), snapshots: integer(1, 50), cleanupMerged: bool,
  allowCommands: value => Array.isArray(value) && value.length <= READ_ONLY.length && value.every(oneOf(READ_ONLY)),
  riskCommands: value => Array.isArray(value) && value.length <= 80 &&
    value.every(line => typeof line === 'string' && line.trim() && !/[\r\n\0]/.test(line) && line.length <= 100)
};

function createSettings({ file, getModels = () => MODELS }) {
  const rules = { ...validators, model: value => getModels().includes(value) };
  function get() {
    const result = { ...defaults };
    let raw;
    try { raw = readJson(file, {}); } catch { return result; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
    for (const [key, check] of Object.entries(rules)) if (check(raw[key])) result[key] = raw[key];
    for (const key of ['worktreeRoot', 'defaultWorkspaceRoot']) {
      if (typeof raw[key] === 'string' && path.isAbsolute(raw[key])) result[key] = raw[key];
    }
    return result;
  }
  function update(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('无效的设置');
    for (const [key, value] of Object.entries(patch)) {
      if (!Object.hasOwn(rules, key) || !rules[key](value)) throw new Error('无效的设置：' + key);
    }
    const next = { ...get(), ...patch };
    saveJson(file, next);
    return next;
  }
  function setFolder(key, folder) {
    if (!['defaultWorkspaceRoot', 'worktreeRoot'].includes(key) || typeof folder !== 'string' ||
      !path.isAbsolute(folder) || !fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new Error('无效的目录');
    const next = { ...get(), [key]: fs.realpathSync(folder) };
    saveJson(file, next);
    return next;
  }
  const theme = () => get().theme;
  const permissionMode = () => get().permissionMode;
  function setTheme(value) {
    if (!THEMES.includes(value)) throw new Error('无效的主题');
    return update({ theme: value }).theme;
  }
  function setPermissionMode(value) {
    if (!PERMISSION_MODES.includes(value)) throw new Error('无效的权限模式');
    return update({ permissionMode: value }).permissionMode;
  }
  return { theme, setTheme, permissionMode, setPermissionMode, get, update, setFolder };
}

// Only these website entry points may be opened from the desktop menu.
const WEBSITE_PATHS = ['/', '/?settings=billing', '/?settings=import_data', '/?settings=personalization'];

function websiteUrl(baseUrl, requested = '/') {
  if (!WEBSITE_PATHS.includes(requested)) throw new Error('无效的网址');
  const url = new URL(requested, baseUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== new URL(baseUrl).origin) throw new Error('无效的网址');
  return url.href;
}

module.exports = { createSettings, websiteUrl, THEMES, PERMISSION_MODES, WEBSITE_PATHS };
