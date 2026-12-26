'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { createCodexHost, writeCodexConfig } = require('./codexHost');
const { browserTarget, createBrowserTurns } = require('./browser');
const { billingError } = require('./billingErrors');
const { takeSnapshot, finishSnapshot, restoreSnapshot } = require('./snapshot');
const {
  createDefaultSessionDir,
  isDirectoryEmpty,
  copyFilesIntoWorkspace,
  validateWorkspaceRelativePath
} = require('./workspace');

const { isClaude, threadOptions } = require('./models');
const { MODELS, EFFORTS, commandPolicy, destructiveGit } = require('./policy');
const emptyChanges = () => ({ added: [], modified: [], deleted: [] });

// Ask Codex to forward writes to the desktop, including edits inside the workspace.
// Only risk-only mode may auto-answer low-risk requests.
const PERMISSION_POLICIES = {
  ask: { approvalPolicy: 'untrusted', sandbox: 'workspace-write' },
  auto: { approvalPolicy: 'untrusted', sandbox: 'workspace-write' },
  full: { approvalPolicy: 'never', sandbox: 'danger-full-access' }
};
function sandboxPolicyOf(mode) {
  return mode === 'full'
    ? { type: 'dangerFullAccess' }
    : { type: 'workspaceWrite', networkAccess: false, writableRoots: [], excludeTmpdirEnvVar: true, excludeSlashTmp: true };
}

const SYSTEM_TOP_LEVELS = new Set([
  '/etc', '/usr', '/bin', '/sbin', '/var', '/tmp', '/users', '/home', '/root', '/system', '/library',
  '/opt', '/proc', '/dev', '/windows', '/applications', '/private', '/mnt', '/media', '/srv', '/boot',
  '/lib', '/lib64', '/run', '/sys', '/snap', '/program files', '/programdata'
]);

const DELETE_COMMANDS = new Set(['remove-item', 'rm', 'ri', 'del', 'erase', 'rd', 'rmdir']);
const OVERWRITE_PATH_FLAGS = new Set(['-path', '-literalpath', '-pspath', '-filepath']);
const OVERWRITE_VALUE_FLAGS = new Set([
  '-value', '-encoding', '-inputobject', '-stream', '-filter', '-include', '-exclude', '-width', '-delimiter'
]);
const MOVE_VALUE_FLAGS = new Set(['-filter', '-include', '-exclude', '-credential']);

function isUncPath(value) {
  return typeof value === 'string' && /^(?:\\\\|\/\/)[^\\/]/.test(value);
}

function looksWindowsPath(value) {
  return typeof value === 'string' &&
    (/^[A-Za-z]:(?:[\\/]|$)/.test(value) || isUncPath(value) || value.includes('\\'));
}

function outside(workspace, candidate, cwd = workspace) {
  if (typeof workspace !== 'string' || typeof candidate !== 'string') return true;
  const windows = process.platform === 'win32' || looksWindowsPath(workspace) ||
    looksWindowsPath(candidate) || looksWindowsPath(cwd);
  const pathImpl = windows ? path.win32 : path;
  let resolved = pathImpl.resolve(cwd, candidate);
  if (isUncPath(resolved)) {
    const base = pathImpl.resolve(workspace);
    if (!isUncPath(base)) return true;
    const relative = pathImpl.relative(base.toLowerCase(), resolved.toLowerCase());
    return relative === '..' || relative.startsWith('..' + pathImpl.sep) || pathImpl.isAbsolute(relative);
  }
  // Resolve existing ancestors too, so paths through symlinks/junctions are flagged.
  let ancestor = resolved;
  while (!fs.existsSync(ancestor) && pathImpl.dirname(ancestor) !== ancestor) ancestor = pathImpl.dirname(ancestor);
  if (process.platform === 'win32' || fs.existsSync(ancestor)) {
    try {
      resolved = pathImpl.join(fs.realpathSync(ancestor), pathImpl.relative(ancestor, resolved));
    } catch { return true; }
  }
  const base = pathImpl.resolve(workspace);
  const relative = pathImpl.relative(windows ? base.toLowerCase() : base, windows ? resolved.toLowerCase() : resolved);
  return relative === '..' || relative.startsWith('..' + pathImpl.sep) || pathImpl.isAbsolute(relative);
}

function unwrapQuotes(value, doubleOnly = false) {
  const text = value.trim();
  if (text.length < 2) return text;
  const quote = text[0];
  if (quote !== '"' && (doubleOnly || quote !== "'")) return text;
  if (text[text.length - 1] !== quote) return text;
  if (quote === '"') {
    for (let i = 1; i < text.length - 1; i++) {
      if (text[i] === '\\' && i + 1 < text.length - 1) { i++; continue; }
      if (text[i] === '"') return text;
    }
    return text.slice(1, -1).replace(/\\"/g, '"');
  }
  if (text.indexOf(quote, 1) !== text.length - 1) return text;
  return text.slice(1, -1);
}

function unwrapWindowsShell(command) {
  const text = command.trim();
  if (!text) return null;
  let executable;
  let rest;
  const quoted = /^(['"])([^'"]+)\1\s+([\s\S]+)$/.exec(text);
  if (quoted) {
    executable = quoted[2];
    rest = quoted[3];
  } else {
    const plain = /^(\S+)\s+([\s\S]+)$/.exec(text);
    if (!plain) return null;
    executable = plain[1];
    rest = plain[2];
  }
  const base = path.win32.basename(executable.replace(/^['"]|['"]$/g, '')).toLowerCase();
  if (base === 'powershell' || base === 'powershell.exe' || base === 'pwsh' || base === 'pwsh.exe') {
    const match = /(?:^|\s)(?:-command|-c)(?=\s|$)\s+([\s\S]+)$/i.exec(rest);
    return match ? unwrapQuotes(match[1]) : null;
  }
  if (base === 'cmd' || base === 'cmd.exe') {
    const match = /(?:^|\s)\/(?:c|k)(?=\s|$)\s+([\s\S]+)$/i.exec(rest);
    return match ? unwrapQuotes(match[1], true) : null;
  }
  return null;
}

// Codex reports commands as the full argv string, e.g. `/bin/zsh -lc 'ls -la'`; judge the inner script.
function unwrapShell(command) {
  let current = typeof command === 'string' ? command.trim() : '';
  for (let depth = 0; depth < 4; depth++) {
    const unix = /^(?:\/\S+\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(current);
    if (unix) { current = unix[2].trim(); continue; }
    const windows = unwrapWindowsShell(current);
    if (windows !== null) { current = windows.trim(); continue; }
    break;
  }
  return current;
}

function lookupEnv(name) {
  const upper = name.toUpperCase();
  if (Object.prototype.hasOwnProperty.call(process.env, name) && process.env[name] !== undefined) return process.env[name];
  for (const key of Object.keys(process.env)) {
    if (key.toUpperCase() === upper && process.env[key] !== undefined) return process.env[key];
  }
  const home = process.env.USERPROFILE || process.env.HOME || 'C:\\Users\\user';
  switch (upper) {
    case 'USERPROFILE':
    case 'HOME':
      return home;
    case 'APPDATA':
      return path.win32.join(home, 'AppData', 'Roaming');
    case 'LOCALAPPDATA':
      return path.win32.join(home, 'AppData', 'Local');
    case 'TEMP':
    case 'TMP':
      return process.env.TEMP || process.env.TMP || process.env.TMPDIR || path.win32.join(home, 'AppData', 'Local', 'Temp');
    case 'SYSTEMROOT':
    case 'WINDIR':
      return process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    case 'PROGRAMFILES':
      return process.env.ProgramFiles || 'C:\\Program Files';
    case 'PROGRAMDATA':
      return process.env.PROGRAMDATA || 'C:\\ProgramData';
    case 'USERNAME':
      return process.env.USERNAME || 'user';
    default:
      return null;
  }
}

function expandPathVariables(candidate, cwd) {
  let value = candidate;
  value = value.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (match, name) => {
    const resolved = lookupEnv(name);
    return resolved === null ? 'C:\\__env__\\' + name : resolved;
  });
  value = value.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (match, name) => {
    const resolved = lookupEnv(name);
    return resolved === null ? 'C:\\__env__\\' + name : resolved;
  });
  if (/^~(?=[\\/]|$)/.test(value)) {
    const home = lookupEnv('USERPROFILE') || lookupEnv('HOME') || 'C:\\Users\\user';
    value = home + value.slice(1);
  }
  return value;
}

function resolvePathLike(cwd, target, workspace) {
  let value = target;
  if (/%[A-Za-z_][A-Za-z0-9_]*%|\$env:[A-Za-z_][A-Za-z0-9_]*|^~(?=[\\/]|$)/i.test(value)) {
    value = expandPathVariables(value, cwd);
  }
  const windows = process.platform === 'win32' || looksWindowsPath(workspace) ||
    looksWindowsPath(cwd) || looksWindowsPath(value);
  return (windows ? path.win32 : path).resolve(cwd, value);
}

function findOverwriteTarget(args) {
  let positional;
  for (let index = 0; index < args.length; index++) {
    const raw = args[index].replace(/^['"]|['"]$/g, '');
    if (!raw) continue;
    if (raw.startsWith('-')) {
      const colon = raw.indexOf(':');
      const flag = (colon > 0 ? raw.slice(0, colon) : raw).toLowerCase();
      const inline = colon > 0 ? raw.slice(colon + 1) : '';
      if (OVERWRITE_PATH_FLAGS.has(flag)) {
        if (inline) return inline;
        if (args[index + 1] !== undefined) return args[index + 1];
        continue;
      }
      if (OVERWRITE_VALUE_FLAGS.has(flag)) {
        if (!inline && args[index + 1] !== undefined) index++;
      }
      continue;
    }
    if (positional === undefined) positional = raw;
  }
  return positional;
}

function findMoveDestination(args) {
  let destination = null;
  const targets = [];
  for (let index = 0; index < args.length; index++) {
    const raw = args[index].replace(/^['"]|['"]$/g, '');
    if (!raw) continue;
    if (raw.startsWith('-')) {
      const colon = raw.indexOf(':');
      const flag = (colon > 0 ? raw.slice(0, colon) : raw).toLowerCase();
      const inline = colon > 0 ? raw.slice(colon + 1) : '';
      if (flag === '-destination') {
        if (inline) destination = inline;
        else if (args[index + 1] !== undefined) destination = args[++index];
        continue;
      }
      if (flag === '-path' || flag === '-literalpath') {
        const value = inline || args[++index];
        if (value) targets.push(value);
        continue;
      }
      if (MOVE_VALUE_FLAGS.has(flag) && !inline) index++;
      continue;
    }
    targets.push(raw);
  }
  if (destination) return destination;
  return targets.length > 1 ? targets[targets.length - 1] : null;
}

function commandName(token) {
  const value = String(token || '').replace(/^['"]|['"]$/g, '');
  const base = value.split(/[\\/]/).pop().toLowerCase();
  return base.replace(/\.(?:exe|com)$/i, '');
}

function parseSegments(command) {
  const tokens = command.match(/"[^"]*"|'[^']*'|[;&|()\n]+|[^\s;&|()<>]+/g) || [];
  const segments = [];
  let current = [];
  for (const token of tokens) {
    if (/^[;&|()\n]+$/.test(token)) {
      if (current.length) { segments.push(current); current = []; }
    } else {
      current.push(token.replace(/^['"]|['"]$/g, ''));
    }
  }
  if (current.length) segments.push(current);
  return segments;
}

function isDangerousCommand(command = '', cwd, workspace) {
  cwd ||= workspace;
  workspace ||= cwd;
  if (!workspace) workspace = process.cwd();
  if (!cwd) cwd = workspace;
  command = unwrapShell(command);
  if (outside(workspace, cwd)) return true;
  if (/(?:^|[\s;&|()\/])(?:rm|sudo)(?=\s|$)|\bgit\s+push\b|\bchmod\s+[^;&|]*-[^\s]*R|\bcurl\b[^|]*\|\s*(?:\/\S+\/)?(?:ba|z)?sh\b/i.test(command)) return true;
  if (/\b(?:invoke-webrequest|iwr|invoke-restmethod|irm|curl)\b[^|\r\n]*\|\s*(?:&\s*)?(?:iex|invoke-expression)\b/i.test(command)) return true;
  const windowsPlatform = process.platform === 'win32' || looksWindowsPath(workspace) || looksWindowsPath(cwd);
  for (const segment of parseSegments(command)) {
    const [first, ...rest] = segment;
    if (!first) continue;
    const name = commandName(first);
    if (name === 'git' && destructiveGit(rest)) return true;
    if (DELETE_COMMANDS.has(name)) return true;
    if (name === 'clear-content' || name === 'format' || name === 'diskpart' || name === 'set-executionpolicy') return true;
    if (name === 'reg' && rest.length > 0 && /^(?:add|delete)$/i.test(rest[0])) return true;
    if (name === 'start-process') {
      for (let index = 0; index < rest.length; index++) {
        const arg = rest[index].toLowerCase();
        if (arg === '-verb' && rest[index + 1]?.toLowerCase() === 'runas') return true;
        if (/^-verb[:=]?runas$/.test(arg)) return true;
      }
    }
    if (name === 'set-content' || name === 'out-file') {
      const target = findOverwriteTarget(rest);
      if (target && fs.existsSync(resolvePathLike(cwd, target, workspace))) return true;
    }
    if (name === 'move-item' || name === 'mv' || name === 'move') {
      const destination = findMoveDestination(rest);
      if (destination && fs.existsSync(resolvePathLike(cwd, destination, workspace))) return true;
    }
  }
  const words = command.match(/"[^"]*"|'[^']*'|[^\s;&|<>]+/g) || [];
  const args = words.map(word => word.replace(/^['"]|['"]$/g, ''));
  for (const arg of args) {
    const candidate = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : arg;
    if (!candidate) continue;
    const unc = isUncPath(candidate);
    const drive = /^[A-Za-z]:[\\/]/.test(candidate);
    const hasEnv = /%[A-Za-z_][A-Za-z0-9_]*%/.test(candidate) || /\$env:[A-Za-z_][A-Za-z0-9_]*/i.test(candidate);
    const home = /^~(?=[\\/]|$)/.test(candidate);
    const parent = /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(candidate);
    const backslash = candidate.includes('\\');
    const relativeBackslash = backslash && !candidate.startsWith('\\') &&
      (windowsPlatform || /^\.{1,2}[\\/]/.test(candidate) || hasEnv || home || parent);
    if (unc || drive || hasEnv || home || parent || relativeBackslash) {
      const expanded = hasEnv || home ? expandPathVariables(candidate, cwd) : candidate;
      if (outside(workspace, expanded, cwd)) return true;
      continue;
    }
    const topLevel = candidate.startsWith('/') ? '/' + candidate.split('/')[1] : null;
    const knownSystem = topLevel !== null && candidate.length > 1 &&
      (SYSTEM_TOP_LEVELS.has(topLevel.toLowerCase()) || fs.existsSync(topLevel));
    const pathLike = knownSystem || /^~(?:\/|$)|(?:^|\/)\.\.(?:\/|$)/.test(candidate);
    const resolved = candidate.startsWith('~') ? path.join(process.env.HOME || '/', candidate.slice(1)) : candidate;
    if (pathLike && outside(workspace, resolved, cwd)) return true;
  }
  const mv = args.findIndex(arg => /(?:^|\/)mv$/.test(arg));
  if (mv >= 0) {
    const targets = args.slice(mv + 1).filter(arg => !arg.startsWith('-'));
    const destination = targets.at(-1);
    if (targets.length > 1 && destination && fs.existsSync(resolvePathLike(cwd, destination, workspace))) return true;
  }
  return false;
}

function mapError(error = {}, meta = {}) {
  const info = error.codexErrorInfo;
  const status = (meta.status >= 400 ? meta.status : undefined) || error.status || info?.httpStatusCode ||
    (typeof info === 'object' && info ? Object.values(info).find(value => value?.httpStatusCode)?.httpStatusCode : undefined);
  const code = typeof meta.code === 'string' ? meta.code.toUpperCase() : error.code;
  if (status === 401 || code === 'INVALID_DESKTOP_TOKEN' || info === 'unauthorized') {
    return { code: 'INVALID_DESKTOP_TOKEN', message: '登录已过期，请重新登录' };
  }
  if (code === 'DEVELOPER_API_NOT_ENABLED') return { code, message: '账号尚未开通开发者 API，请联系管理员开通' };
  const billing = billingError(code);
  if (billing) return billing;
  if (status === 429 || info === 'rateLimitExceeded' || info === 'usageLimitExceeded') {
    const lower = typeof code === 'string' ? code.toLowerCase() : '';
    const suffix = meta.requestId ? '（请求 ID: ' + meta.requestId + '）' : '';
    if (lower === 'gateway_concurrency_limit' || lower === 'gateway_queue_full') {
      return { code, message: '当前套餐同一时间只能执行 1 个请求，另一个请求（可能来自网页端或其他客户端）尚未结束，请稍后重试' + suffix };
    }
    if (info === 'usageLimitExceeded') {
      return { code: code || 'QUOTA_EXHAUSTED', message: '套餐额度已用完，请到网页端查看用量或充值' + suffix };
    }
    return { code: code || 'RATE_LIMITED', message: '已达套餐每分钟请求上限，已自动等待重试仍未成功，请约 1 分钟后再试' + suffix };
  }
  if (status >= 500 || ['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected', 'responseTooManyFailedAttempts'].some(key => info?.[key])) {
    return { code: code || 'GATEWAY_UNAVAILABLE', message: 'SynthOS 网关暂时不可用或响应超时' +
      (meta.requestId ? '（请求 ID: ' + meta.requestId + '）' : '') };
  }
  return { code: typeof code === 'string' ? code : 'CODEX_ERROR', message: error.message || '任务执行失败，请重试' };
}

// Codex reports cumulative counters. A missing detail on an old thread is
// unknown, except at a zero baseline. Never add a subset back to its parent.
function turnTokenUsage(total, start) {
  const valid = n => Number.isSafeInteger(n) && n >= 0;
  const usage = {};
  for (const [key, part] of [['inputTokens', 'cachedInputTokens'], ['outputTokens', 'reasoningOutputTokens']]) {
    if (!valid(total?.[key]) || !valid(start?.[key]) || total[key] < start[key]) return;
    usage[key] = total[key] - start[key];
    const previous = start[key] === 0 ? 0 : start[part];
    if (!valid(total[part]) || !valid(previous) || previous > start[key]) continue;
    const delta = total[part] - previous;
    if (valid(delta) && delta <= usage[key]) usage[part] = delta;
  }
  return usage;
}

function createWork({ codexPath, codexArgs = [], codexHome, snapshotRoot, proxy, env = {},
  initial = {}, git = null, getModels = () => MODELS, getPreferences = () => ({}), expandPrompt = async (_, text) => text,
  defaultWorkspaceRoot = null, permissionMode: initialPermissionMode = 'ask', onPermissionModeChange = () => {},
  onEvent = () => {}, onTurnCompleted = () => {}, onAuthExpired = () => {} }) {
  let workspace = initial.workspace || null;
  let permissionMode = PERMISSION_POLICIES[initialPermissionMode] ? initialPermissionMode : 'ask';
  let workspaceMode = initial.project ? 'custom' : 'default';
  // Keep the recorded model on resume. A revoked Claude thread needs a manual
  // selection before sending, never an implicit switch to a paid GPT request.
  let model = isClaude(initial.model) || getModels().includes(initial.model) ? initial.model : MODELS[0];
  const checkModel = () => {
    if (!getModels().includes(model)) throw new Error('当前账号暂时无法使用 Claude，请核对年费权限或选择其他模型');
  };
  let effort = EFFORTS.includes(initial.effort) ? initial.effort : 'medium';
  let threadId = initial.threadId || null;
  let host = null;
  let hostModel;
  let active = null;
  let undoing = false;
  let importing = false;
  let stopping;
  let lastUsage = initial.lastUsage || { inputTokens: 0, outputTokens: 0 };
  let compactWaiter = null;
  const approvals = new Map();
  const turnWorkspaces = new Map();
  const workspaceLabelOf = () => {
    if (workspaceMode === 'default') return '默认工作区';
    return workspace ? path.basename(workspace) || workspace : '';
  };
  const state = () => ({
    workspace,
    workspaceMode,
    workspaceLabel: workspaceLabelOf(),
    model,
    models: [...getModels()], effort, lastUsage,
    running: !!active || browser.running() || undoing || importing || !!stopping || !!compactWaiter,
    threadId,
    permissionMode
  });
  const idle = () => {
    if (active || browser.running() || undoing || importing || stopping || compactWaiter) throw new Error('请等待当前任务结束');
  };
  const emit = (type, fields = {}) => onEvent({ type, ...fields });
  const browser = createBrowserTurns(emit, getPreferences);
  const recordResponse = meta => {
    if (compactWaiter) {
      const billing = billingError(meta?.code);
      if (billing && !compactWaiter.billing) {
        compactWaiter.billing = billing;
        compactWaiter.reject(new Error(billing.message));
      }
      return;
    }
    if (!active || active.finishing) return;
    const turn = active;
    if (turn.reportedError || billingError(turn.meta?.code)) return;
    turn.meta = meta;
    if (meta?.effectiveModel && isClaude(model) && !turn.fallback && meta.status >= 200 && meta.status < 300) {
      turn.fallback = true;
      const notifyFallback = () => emit('model-fallback', { turnId: turn.id,
        effectiveModel: meta.effectiveModel, contextLimit: meta.contextLimit });
      if (turn.id) notifyFallback();
      else turn.buffer.push(notifyFallback);
    }
    if (billingError(meta?.code)) {
      const notifyQuota = () => {
        if (turn === active && !turn.finishing && !turn.reportedError) reportError(turn, {}, false);
      };
      if (turn.id) notifyQuota();
      else turn.buffer.push(notifyQuota);
      return;
    }
    if (meta?.waitingMs && active.id) {
      const seconds = Math.max(1, Math.round(meta.waitingMs / 1000));
      const busy = /concurrency|queue_full/i.test(String(meta.code || ''));
      emit('error', { turnId: active.id, code: 'RATE_LIMITED', retrying: true,
        message: (busy ? '套餐同一时间只能执行 1 个请求，正在排队' : '已达套餐每分钟请求上限') + '，约 ' + seconds + ' 秒后自动继续' });
    }
  };

  function ensureDefaultWorkspace() {
    if (!workspace && defaultWorkspaceRoot) {
      workspace = createDefaultSessionDir(defaultWorkspaceRoot);
      workspaceMode = 'default';
    }
    return state();
  }

  function setWorkspace(folder) {
    idle();
    const resolved = fs.realpathSync(folder);
    if (!fs.statSync(resolved).isDirectory()) throw new Error('请选择工作文件夹');
    if (workspace !== resolved || workspaceMode !== 'custom') {
      workspace = resolved;
      workspaceMode = 'custom';
      threadId = null;
      lastUsage = { inputTokens: 0, outputTokens: 0 };
      turnWorkspaces.clear();
    }
    return state();
  }

  function useDefaultWorkspace() {
    idle();
    if (!defaultWorkspaceRoot) throw new Error('未配置默认工作区');
    if (workspaceMode === 'default' && workspace && !threadId && isDirectoryEmpty(workspace)) {
      return state();
    }
    workspace = createDefaultSessionDir(defaultWorkspaceRoot);
    workspaceMode = 'default';
    threadId = null;
    lastUsage = { inputTokens: 0, outputTokens: 0 };
    turnWorkspaces.clear();
    return state();
  }

  async function importFiles(filePaths) {
    idle();
    if (!workspace && defaultWorkspaceRoot) ensureDefaultWorkspace();
    if (!workspace) throw new Error('请先选择工作文件夹');
    importing = true;
    try {
      const gitWorkspace = !!git && (await git.info(workspace)).git;
      const files = await copyFilesIntoWorkspace(workspace, filePaths, { gitWorkspace });
      return { files, state: state() };
    } finally {
      importing = false;
    }
  }

  function setModel(id) {
    idle();
    if (!getModels().includes(id)) throw new Error('不支持的模型');
    model = id;
    return state();
  }

  function setEffort(value) {
    idle();
    if (!EFFORTS.includes(value)) throw new Error('无效的推理档位');
    effort = value;
    return state();
  }

  // Allowed while a task runs: approvals follow the new mode at once, the sandbox from the next turn.
  function setPermissionMode(mode) {
    if (!Object.hasOwn(PERMISSION_POLICIES, mode)) throw new Error('无效的权限模式');
    permissionMode = mode;
    onPermissionModeChange(mode);
    return state();
  }

  function clearApprovals() {
    for (const requestId of approvals.keys()) emit('approval-resolved', { requestId });
    approvals.clear();
  }

  async function complete(turn, status, error) {
    if (active !== turn || turn.finishing) return;
    turn.finishing = true;
    Promise.resolve().then(onTurnCompleted).catch(() => {});
    clearApprovals();
    if (error && !turn.reportedError) reportError(turn, error, false);
    let changed = emptyChanges();
    let undoable = false;
    try {
      changed = turn.git ? await git.finish(workspace, turn.snapshotId)
        : await finishSnapshot(workspace, turn.snapshotId, { root: snapshotRoot, keep: getPreferences().snapshots });
      undoable = Object.values(changed).some(list => list.length > 0);
    } catch {
      emit('error', { turnId: turn.id, code: 'SNAPSHOT_FAILED', message: '无法保存任务结束后的快照', retrying: false });
    } finally {
      active = null;
      emit('turn-completed', { turnId: turn.id, snapshotId: turn.snapshotId, status, changed, git: turn.git, undoable: undoable && !turn.git, workspace, workspaceMode });
    }
  }

  function reportError(turn, error, retrying) {
    const mapped = mapError(error, turn.meta);
    emit('error', { turnId: turn.id, ...mapped, retrying });
    if (!retrying) {
      turn.reportedError = true;
      if (mapped.code === 'INVALID_DESKTOP_TOKEN') Promise.resolve().then(onAuthExpired).catch(() => {});
    }
  }

  function changesOf(changes = []) {
    return changes.map(change => ({
      path: change.path, kind: typeof change.kind === 'object' ? change.kind.type : change.kind, diff: change.diff
    }));
  }

  function notify(method, params) {
    if (method === 'thread/compacted') {
      if (params.threadId && params.threadId !== threadId) return;
      emit('compacted', { turnId: params.turnId || null });
      compactWaiter?.resolve();
      return;
    }
    // A manual compaction runs as its own turn while no user turn is active (0.172.0 no longer sends thread/compacted).
    if (compactWaiter && !active && (!params.threadId || params.threadId === threadId)) {
      if (method === 'item/completed' && params.item?.type === 'contextCompaction') emit('compacted', { turnId: params.turnId || null });
      if (method === 'turn/completed') {
        const failed = params.turn?.status === 'failed';
        compactWaiter[failed ? 'reject' : 'resolve'](failed ? new Error(mapError(params.turn.error || {}).message) : undefined);
      }
      return;
    }
    if (method === 'serverRequest/resolved') {
      if (approvals.delete(params.requestId)) emit('approval-resolved', { requestId: params.requestId });
      return;
    }
    const turn = active;
    if (!turn || (params.threadId && params.threadId !== threadId)) return;
    if (!turn.id) { turn.buffer.push(() => notify(method, params)); return; }
    const turnId = params.turnId || params.turn?.id || turn.id;
    if (turnId !== turn.id || turn.finishing) return;
    const fields = { turnId, itemId: params.itemId };
    switch (method) {
      case 'item/agentMessage/delta':
        emit('agent-delta', { ...fields, delta: params.delta }); break;
      case 'item/commandExecution/outputDelta':
        if (params.delta) {
          turn.streamed.add(params.itemId);
          emit('command-output', { ...fields, delta: params.delta });
        }
        break;
      case 'item/started':
      case 'item/completed': {
        const item = params.item;
        const itemFields = { turnId, itemId: item.id };
        turn.items.set(item.id, item);
        const status = item.status === 'inProgress' ? 'running' : item.status;
        if (item.type === 'agentMessage' && method === 'item/completed') emit('agent-message', { ...itemFields, text: item.text });
        if (item.type === 'commandExecution') {
          emit('command', { ...itemFields, command: item.command, cwd: item.cwd, status, exitCode: item.exitCode });
          if (method === 'item/completed' && item.aggregatedOutput && !turn.streamed.has(item.id)) {
            emit('command-output', { ...itemFields, delta: item.aggregatedOutput.slice(-256000) });
          }
        }
        if (item.type === 'fileChange') emit('file-change', { ...itemFields, changes: changesOf(item.changes), status });
        if (item.type === 'contextCompaction') emit('compaction', { ...itemFields, status: method === 'item/completed' ? 'completed' : 'running' });
        break;
      }
      case 'item/fileChange/patchUpdated': {
        const item = turn.items.get(params.itemId) || {};
        item.changes = params.changes;
        turn.items.set(params.itemId, item);
        emit('file-change', { ...fields, changes: changesOf(params.changes), status: 'running' });
        break;
      }
      case 'turn/diff/updated':
        turn.diff = params.diff;
        break;
      case 'thread/tokenUsage/updated': {
        const total = turnTokenUsage(params.tokenUsage?.total, { inputTokens: 0, outputTokens: 0 });
        if (!total) break;
        const usage = turnTokenUsage(total, turn.usageStart);
        if (usage) emit('usage', { turnId, ...usage });
        lastUsage = total;
        break;
      }
      case 'error':
        if (!turn.reportedError) reportError(turn, params.error, params.willRetry);
        break;
      case 'turn/completed':
        turn.finalization = complete(turn, params.turn.status, params.turn.error); break;
    }
  }

  function serverRequest(id, method, params) {
    const turn = active;
    if (turn && !turn.id) { turn.buffer.push(() => serverRequest(id, method, params)); return; }
    const commandApproval = method === 'item/commandExecution/requestApproval';
    const fileApproval = method === 'item/fileChange/requestApproval';
    if (!commandApproval && !fileApproval) {
      host?.respondError(id, -32601, 'Unsupported server request');
      return;
    }
    if (!turn || turn.id !== params.turnId || threadId !== params.threadId || turn.finishing) {
      host?.respond(id, { decision: 'cancel' }); return;
    }
    const item = turn.items.get(params.itemId) || {};
    const approval = { requestId: id, kind: commandApproval ? 'command' : 'file', turnId: turn.id,
      itemId: params.itemId, reason: params.reason || undefined };
    let allowed = false;
    if (commandApproval) {
      approval.command = params.command || item.command || '';
      approval.cwd = params.cwd || item.cwd || workspace;
      const prefs = getPreferences();
      const rule = commandPolicy(unwrapShell(approval.command), prefs);
      allowed = rule.allowed;
      const actionDanger = Array.isArray(params.commandActions) && params.commandActions.some(
        action => typeof action?.command === 'string' && (commandPolicy(unwrapShell(action.command), prefs).danger ||
          isDangerousCommand(action.command, approval.cwd, workspace))
      );
      approval.danger = !approval.command || rule.danger || !!params.networkApprovalContext || actionDanger || isDangerousCommand(approval.command, approval.cwd, workspace);
    } else {
      const changes = params.changes || item.changes || [];
      approval.changes = changesOf(changes);
      approval.danger = !!params.grantRoot || !changes.length || changes.some(change =>
        (change.kind?.type || change.kind) === 'delete' || outside(workspace, change.path) ||
        (change.kind?.move_path && outside(workspace, change.kind.move_path)));
    }
    if ((permissionMode === 'auto' || allowed) && !approval.danger) {
      host?.respond(id, { decision: 'accept' });
      return;
    }
    approvals.set(id, { answered: false });
    emit('approval', approval);
  }

  function approve({ requestId, decision }) {
    if (decision !== 'accept' && decision !== 'decline') throw new Error('无效的审批决定');
    if (browser.running()) return browser.approve(requestId, decision);
    const entry = approvals.get(requestId);
    if (!entry || entry.answered || !host) throw new Error('该审批已结束');
    host.respond(requestId, { decision });
    entry.answered = true;
    return true;
  }

  async function ensureHost() {
    // Thread options are read at start/resume, not when the picker changes.
    if (host && isClaude(hostModel) !== isClaude(model)) {
      const previous = host;
      host = null;
      await previous.stop();
    }
    if (host) return;
    const { port, localKey } = await proxy.start();
    await writeCodexConfig(codexHome, { port, model });
    const next = createCodexHost({
      codexPath, codexArgs, codexHome, env: { ...env, SYNTHOS_LOCAL_KEY: localKey },
      onNotification: notify, onServerRequest: serverRequest,
      onExit: () => {
        if (host !== next) return;
        host = null;
        clearApprovals();
        compactWaiter?.reject(new Error('Codex 进程已退出，请重试'));
        if (active) {
          const error = { message: 'Codex 进程已退出，请重试' };
          if (active.id && !active.finishing) active.finalization = complete(active, active.cancelled ? 'interrupted' : 'failed', active.cancelled ? null : error);
          else active.exitError = error;
        }
      }
    });
    host = next;
    hostModel = model;
    try {
      await next.start();
      if (threadId) await next.request('thread/resume', { threadId, cwd: workspace, model, modelProvider: 'synthos', ...threadOptions(model),
        ...PERMISSION_POLICIES[permissionMode] });
    } catch (error) { await next.stop(); if (host === next) host = null; throw error; }
  }

  function send({ text = '', attachments = [] } = {}, openBrowser) {
    idle();
    if (!workspace && defaultWorkspaceRoot) ensureDefaultWorkspace();
    if (!workspace) throw new Error('请先选择工作文件夹');
    if (typeof text !== 'string') throw new Error('请输入任务内容');
    if (!Array.isArray(attachments)) throw new Error('无效的附件列表');
    const trimmed = text.trim();
    const cleanAttachments = [];
    const seen = new Set();
    for (const rel of attachments) {
      const checked = validateWorkspaceRelativePath(workspace, rel);
      if (!seen.has(checked.relativePath)) {
        seen.add(checked.relativePath);
        cleanAttachments.push(checked.relativePath);
      }
    }
    if (!trimmed && cleanAttachments.length === 0) throw new Error('请输入任务内容');
    if (openBrowser && !cleanAttachments.length) {
      const target = browserTarget(trimmed);
      if (target) return browser.start(trimmed, target, openBrowser, permissionMode);
    }
    checkModel();
    const task = /^\/review(?:\s|$)/.test(trimmed)
      ? '请审查当前项目中的未提交变更，按严重程度列出具体问题，附上文件与行号、影响及建议。只做审查，不修改文件。\n' + trimmed.slice(7).trim()
      : trimmed;
    const promptText = cleanAttachments.length > 0
      ? `[已附带工作区文件]\n${cleanAttachments.map(rel => `- ${rel}`).join('\n')}\n\n${task || '请查看并处理以上附带的工作区文件。'}`
      : task;
    const turn = {
      id: null, snapshotId: randomUUID(), items: new Map(), streamed: new Set(), buffer: [], usageStart: lastUsage,
      displayText: trimmed, attachments: cleanAttachments, workspace
    };
    active = turn;
    turn.startup = startTurn(turn, promptText);
    return turn.startup;
  }

  async function startTurn(turn, promptText) {
    function checkCancelled() {
      if (turn.cancelled) throw Object.assign(new Error('已取消任务'), { code: 'CANCELLED' });
    }
    try {
      if (turn.displayText.startsWith('/') && !/^\/review(?:\s|$)/.test(turn.displayText)) {
        const expanded = await expandPrompt(workspace, turn.displayText);
        promptText = promptText.slice(0, -turn.displayText.length) + expanded;
      }
      checkCancelled();
      await ensureHost();
      checkCancelled();
      if (!threadId) {
        const result = await host.request('thread/start', { cwd: workspace, model, modelProvider: 'synthos', ...threadOptions(model),
          ...PERMISSION_POLICIES[permissionMode] });
        threadId = result.thread.id;
      }
      checkCancelled();
      turn.git = !!git && (await git.info(workspace)).git;
      if (turn.git) await git.begin(workspace, turn.snapshotId);
      else await takeSnapshot(workspace, turn.snapshotId, { root: snapshotRoot, keep: getPreferences().snapshots });
      checkCancelled();
      checkModel();
      const result = await host.request('turn/start', { threadId, model, effort,
        approvalPolicy: PERMISSION_POLICIES[permissionMode].approvalPolicy, sandboxPolicy: sandboxPolicyOf(permissionMode),
        input: [{ type: 'text', text: promptText, text_elements: [] }] });
      const id = result.turn.id;
      // RPC IDs are scoped to a host. Independent hosts can return the same ID.
      turn.id = id;
      turnWorkspaces.set(id, { workspace: turn.workspace, snapshotId: turn.snapshotId });
      emit('turn-started', { turnId: id, git: turn.git, snapshotId: turn.snapshotId, text: turn.displayText, attachments: turn.attachments });
      for (const callback of turn.buffer.splice(0)) callback();
      if (turn.exitError && !turn.finishing) {
        turn.finalization = complete(turn, turn.cancelled ? 'interrupted' : 'failed', turn.cancelled ? null : turn.exitError);
      } else if (turn.cancelled && !turn.finishing) {
        await host?.stop();
      }
      return { turnId: id };
    } catch (error) {
      // A timed-out turn/start may have started a task. Terminate before accepting another turn.
      await host?.stop();
      host = null;
      if (turn.git && !turn.id) await git.discard(workspace, turn.snapshotId).catch(() => {});
      if (active === turn) active = null;
      throw error;
    }
  }

  async function interrupt() {
    browser.interrupt();
    const turn = active;
    if (turn && !turn.finishing) {
      turn.cancelled = true;
      if (turn.id && host) {
        for (const [id, entry] of approvals) {
          if (!entry.answered) { host.respond(id, { decision: 'cancel' }); entry.answered = true; }
        }
        try {
          await host.request('turn/interrupt', { threadId, turnId: turn.id }, { timeoutMs: 2000 });
        } catch {
          // Fall through to process-tree termination if the server did not respond in time.
        }
      }
      // Do not leave a model request or a gate slot behind if the server
      // acknowledges an interrupt without sending turn/completed.
      if (host && active === turn && !turn.finishing) {
        const currentHost = host;
        await currentHost.stop();
        if (host === currentHost) host = null;
      }
      await turn.startup?.catch(() => {});
    }
    await turn?.finalization;
    await cancelCompaction();
    return true;
  }

  async function cancelCompaction() {
    const waiter = compactWaiter;
    if (!waiter) return;
    waiter.reject(new Error('已取消压缩'));
    await waiter.closed;
  }

  // Register cancellation before starting the host. The completion notification
  // and the JSON-RPC response can arrive in either order.
  async function compact({ timeoutMs = 180000 } = {}) {
    idle();
    checkModel();
    if (!threadId) throw new Error('当前没有可压缩的对话');
    const waiter = {};
    const done = new Promise((resolve, reject) => { Object.assign(waiter, { resolve, reject }); });
    waiter.closed = new Promise(resolve => { waiter.close = resolve; });
    compactWaiter = waiter;
    const timer = setTimeout(() => waiter.reject(new Error('压缩对话超时，请重试')), timeoutMs);
    let requested = false;
    const starting = ensureHost().then(() => {
      if (waiter.cancelled) return;
      requested = true;
      return host.request('thread/compact/start', { threadId });
    });
    try {
      await Promise.all([starting, done]);
      return true;
    } catch (error) {
      waiter.cancelled = true;
      await host?.stop();
      await starting.catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer);
      compactWaiter = null;
      waiter.close();
      if (requested) Promise.resolve().then(onTurnCompleted).catch(() => {});
    }
  }

  function newThread() {
    idle();
    const hadActivity = Boolean(threadId) || (workspace && !isDirectoryEmpty(workspace));
    threadId = null;
    lastUsage = { inputTokens: 0, outputTokens: 0 };
    turnWorkspaces.clear();
    if (workspaceMode === 'default' && defaultWorkspaceRoot && (!workspace || hadActivity)) {
      workspace = createDefaultSessionDir(defaultWorkspaceRoot);
    }
    return true;
  }

  async function undo(turnId, snapshotId) {
    idle();
    if (!workspace) throw new Error('请先选择工作文件夹');
    const recorded = turnWorkspaces.get(turnId);
    if (recorded && recorded.workspace !== workspace) {
      throw new Error('当前已切换工作区，无法撤销原工作区的修改');
    }
    undoing = true;
    try { return await restoreSnapshot(workspace, snapshotId || recorded?.snapshotId || turnId, { root: snapshotRoot }); }
    finally { undoing = false; }
  }

  function stop() {
    if (stopping) return stopping;
    stopping = (async () => {
      browser.interrupt();
      const turn = active;
      if (turn) turn.cancelled = true;
      await cancelCompaction();
      await host?.stop();
      await turn?.startup?.catch(() => {});
      await host?.stop();
      await turn?.finalization;
      await proxy.stop?.();
      host = null;
      threadId = null;
      lastUsage = { inputTokens: 0, outputTokens: 0 };
      turnWorkspaces.clear();
      clearApprovals();
    })().finally(() => { stopping = null; });
    return stopping;
  }

  return {
    state, ensureDefaultWorkspace, setWorkspace, useDefaultWorkspace, importFiles,
    turnBillingError: () => compactWaiter?.billing || billingError(active?.meta?.code),
    setModel, setEffort, setPermissionMode, send, interrupt, newThread, compact, approve, undo, stop, recordResponse
  };
}

module.exports = { createWork, isDangerousCommand, mapError, turnTokenUsage, MODELS, EFFORTS, PERMISSION_POLICIES, sandboxPolicyOf };
