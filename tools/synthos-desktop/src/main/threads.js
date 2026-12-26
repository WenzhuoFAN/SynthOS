'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { createSkills } = require('./skills');
const { createAutomations } = require('./automations');
const { hasSnapshot } = require('./snapshot');
const { createTerminal } = require('./terminal');
const { createWork, MODELS } = require('./work');
const { createTextChat } = require('./textChat');
const { hasReplyLink } = require('./browser');
const { createDefaultSessionDir, isInsideDir } = require('./workspace');
const { createLegacyImport, readThreadIndex } = require('./legacyImport');

const { readJson, saveJson } = require('./storage');

function recordEvent(events, event, keepHistory = false) {
  const last = events.at(-1);
  if (['agent-delta', 'command-output'].includes(event.type) && last?.type === event.type &&
      last.itemId === event.itemId && last.turnId === event.turnId) {
    last.delta = (last.delta + event.delta).slice(-256000);
    return;
  }
  if (event.type === 'agent-message' && last?.type === 'agent-delta' && last.itemId === event.itemId) events.pop();
  if (event.type === 'turn-started' && !keepHistory) {
    const starts = events.filter(e => e.type === 'turn-started');
    if (starts.length >= 100) events.splice(0, events.indexOf(starts.at(-99)));
  }
  events.push({ ...event, time: Date.now() });
}

function createThreads({ root, defaultWorkspaceRoot, worktreeRoot, codexPath, codexArgs, git, proxyFactory, openBrowser,
  getProjects = () => [], legacyHome = path.join(path.dirname(root), 'codex'),
  getModels = () => MODELS, getPreferences = () => ({}), skillsHome, projectAllowed = () => true, onEvent = () => {}, onTurnCompleted, onAuthExpired, env }) {
  const terminal = createTerminal({ onEvent, getPreferences });
  const records = new Map();
  const sessions = new Map();
  const history = new Map();
  const locks = new Set();
  const cleaning = new Set();
  const automationWaiters = new Map();
  let historySync, accountEmail;
  function attachSync() {
    if (account && !stopping) historySync?.start({ directory: account, email: accountEmail, rows: () => [...records.values()] });
  }
  let account, activeId, skills, automations, cleanupTimer, stopping, legacy, indexExtras, savedIndex;
  const indexPath = () => path.join(account, 'threads.json');
  const threadPath = id => path.join(account, id);
  const logPath = id => path.join(threadPath(id), 'events.json');
  function persist(extras = indexExtras, added = []) {
    const value = { ...extras, activeId, threads: [...records.values(), ...added] };
    saveJson(indexPath(), value);
    savedIndex = JSON.stringify(value);
  }
  const get = (id = activeId) => {
    const row = records.get(id);
    if (!row) throw new Error('找不到该对话');
    return row;
  };
  function log(id) {
    if (!history.has(id)) {
      const events = readJson(logPath(id), []);
      if (!Array.isArray(events)) throw new Error('对话记录无效');
      history.set(id, events);
    }
    return history.get(id);
  }
  function hasMessageLink(id, turnId, itemId, href) {
    if (!records.has(id) || !turnId || !itemId) return false;
    return log(id).some(event => event.type === 'agent-message' && event.turnId === turnId &&
      event.itemId === itemId && hasReplyLink(event.text, href));
  }

  function openAccount(email) {
    if (!email || typeof email !== 'string') throw new Error('请先登录 SynthOS');
    const key = createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 24);
    const next = path.join(root, key);
    if (next === account) return;
    if (stopping || account) throw new Error('正在退出上一个账号，请稍后重试');
    const data = readThreadIndex(next);
    savedIndex = JSON.stringify(data);
    const { threads, activeId: savedId, ...extras } = data;
    account = next;
    accountEmail = email;
    indexExtras = extras;
    records.clear();
    history.clear();
    for (const row of threads) {
      if (row.running) {
        row.running = false;
        row.pending = false;
        row.unread = true;
        const events = log(row.id);
        const { turnId, localAction } = events.findLast(e => e.type === 'turn-started') || {};
        if (turnId && !events.some(e => e.type === 'turn-completed' && e.turnId === turnId)) {
          recordEvent(events, { type: 'turn-completed', turnId, localAction, status: 'interrupted', undoable: false });
          saveJson(logPath(row.id), events);
        }
      }
      records.set(row.id, row);
    }
    activeId = records.has(savedId) ? savedId : null;
    legacy = createLegacyImport({ root, account, home: legacyHome, defaultWorkspaceRoot, getProjects, getPreferences,
      claims: extras.legacyImports, commit(claims, rows) {
        if (account !== next || stopping || rows.some(row => records.has(row.id))) throw new Error('对话已变化，请重试');
        if (JSON.stringify(readThreadIndex(next)) !== savedIndex) throw new Error('对话索引已变化，请重启后重试');
        const updated = { ...indexExtras, legacyImports: claims };
        persist(updated, rows);
        indexExtras = updated;
        for (const row of rows) records.set(row.id, row);
        if (rows.length) changed();
      } });
    skills = createSkills({ home: skillsHome, file: path.join(account, 'skills.json') });
    automations = createAutomations({
      file: path.join(account, 'automations.json'),
      run: job => {
        if (job.project && (!projectAllowed(job.project) || !fs.existsSync(job.project) ||
          fs.realpathSync(job.project) !== job.project)) throw new Error('目标项目已移除或路径已变化');
        return runAutomation(job);
      },
      onChange: state => { if (account === next) onEvent({ type: 'automations', ...state }); }
    });
    automations.start();
    attachSync();
    cleanupTimer = setInterval(() => void cleanup().catch(() => {}), 5 * 60000);
    cleanupTimer.unref();
    void cleanup().catch(() => {});
  }

  function list() {
    return [...records.values()].map(({ id, title, project, running, unread, pending, updatedAt, worktree, pinned, archived, legacyId, textOnly }) =>
      ({ id, title, project, running, unread, pending, updatedAt, worktree: !!worktree, pinned, archived, legacy: !!legacyId, textOnly: !!textOnly, terminal: terminal.running(id) }))
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt);
  }
  function changed() {
    onEvent({ type: 'threads', threads: list() });
    historySync?.schedule();
  }

  function readOnly(row) {
    if (!row.legacyId) return false;
    if (row.project && !projectAllowed(row.project)) return true;
    try { return fs.realpathSync(row.workspace) !== row.workspace || !fs.statSync(row.workspace).isDirectory(); }
    catch { return true; }
  }

  function state(id = activeId) {
    const row = records.get(id);
    if (!row) return { workspace: null, project: null, workspaceMode: 'default', running: false, models: [...getModels()] };
    return { ...row, localId: id, readOnly: readOnly(row), workspaceMode: row.project ? 'custom' : 'default',
      workspaceLabel: row.textOnly ? '纯对话' : row.project ? path.basename(row.project) : '默认工作区',
      models: getModels().filter(id => !row.textOnly || MODELS.includes(id)) };
  }
  function availableEvents(id) {
    const row = get(id);
    const root = path.join(account, 'snapshots');
    return log(id).map(event => {
      if (!event.undoable || hasSnapshot(row.workspace, event.snapshotId || event.turnId, root)) return event;
      return { ...event, expired: true, undoable: false };
    });
  }
  const snapshot = id => ({ ...state(id), history: availableEvents(id), threads: list() });

  function create(project = null, { worktree, background = false, title = '新对话', textOnly = false } = {}) {
    if (!account) throw new Error('请先登录 SynthOS');
    if (textOnly && (project || worktree || background)) throw new Error('纯对话不能关联项目或自动化任务');
    const prefs = getPreferences();
    if (project) {
      project = fs.realpathSync(project);
      if (!fs.statSync(project).isDirectory()) throw new Error('项目不是文件夹');
    }
    const id = randomUUID();
    // Keep an absolute path for older thread indexes. No workspace is created
    // or opened for chat, including when the user's project disk is offline.
    const workspace = textOnly ? path.join(defaultWorkspaceRoot, id) :
      worktree?.workspace || project || createDefaultSessionDir(prefs.defaultWorkspaceRoot || defaultWorkspaceRoot);
    const row = { id, title, project, workspace, worktree, updatedAt: Date.now(),
      running: false, pending: false, unread: false, threadId: null,
      model: prefs.model || MODELS[0], permissionMode: background && prefs.permissionMode === 'full' ? 'auto' : prefs.permissionMode || 'auto',
      effort: prefs.effort || 'medium' };
    if (textOnly) {
      row.textOnly = true;
      if (!MODELS.includes(row.model)) row.model = MODELS[0];
    }
    records.set(row.id, row);
    if (!background) activeId = row.id;
    persist();
    changed();
    return snapshot(row.id);
  }

  function select(id) {
    const row = get(id);
    if (cleaning.has(id)) throw new Error('正在清理已合并的 Worktree');
    if (!row.textOnly && !row.cleaned && !row.legacyId && !fs.existsSync(row.workspace)) throw new Error('此对话的工作文件夹已不存在');
    activeId = id;
    row.unread = false;
    persist();
    changed();
    return snapshot(id);
  }

  function ensureDefaultWorkspace() {
    if (activeId && (get().textOnly || get().cleaned || get().legacyId || fs.existsSync(get().workspace))) return snapshot(activeId);
    return create();
  }
  const newThread = () => create(activeId && !readOnly(get()) ? get().project : null);
  function setWorkspace(project) {
    const latest = list().find(item => !item.textOnly && item.project === project && !item.archived && !item.worktree && fs.existsSync(get(item.id).workspace));
    return latest ? select(latest.id) : create(project);
  }
  async function isolated(project) {
    const worktree = await git.createWorktree(project, getPreferences().worktreeRoot || worktreeRoot);
    return create(project, { worktree });
  }

  function busyAt(dir) {
    return [...locks].some(other => isInsideDir(dir, other) || isInsideDir(other, dir));
  }
  function lock(row) {
    if (row.textOnly) {
      if (row.running) throw new Error('请等待当前回复结束');
      return;
    }
    if (readOnly(row)) throw new Error('当前为只读模式，请重新添加原项目文件夹');
    if (row.cleaned || cleaning.has(row.id)) throw new Error('此 Worktree 已清理，请新建本地对话');
    if (busyAt(row.workspace)) throw new Error('此目录已有任务在运行，请新建 Worktree 并行工作，或等待任务结束');
    if (fs.realpathSync(row.workspace) !== row.workspace) throw new Error('工作区路径已改变，请重新选择项目');
    locks.add(row.workspace);
  }
  async function exclusive(id, action) {
    const row = get(id);
    if (row.textOnly) throw new Error('纯对话不支持工作区操作');
    lock(row);
    try { return await action(row); }
    finally { locks.delete(row.workspace); }
  }
  function session(id = activeId) {
    const row = get(id);
    if (sessions.has(id)) return sessions.get(id).work;
    const entry = { pending: new Set() };
    const proxy = proxyFactory({
      onResponse: meta => entry.work.recordResponse(meta),
      getTurnBillingError: () => entry.work.turnBillingError()
    });
    const createSession = row.textOnly ? createTextChat : createWork;
    entry.work = createSession({
      getHistory: () => log(id),
      initial: row, permissionMode: row.permissionMode, codexPath, codexArgs, env, getPreferences, getModels,
      expandPrompt: (cwd, text) => skills.expand(cwd, text),
      codexHome: path.join(threadPath(id), 'codex'), snapshotRoot: path.join(account, 'snapshots'),
      proxy, git, onTurnCompleted, onAuthExpired,
      onEvent: event => {
        if (records.get(id) !== row) return;
        const events = log(id);
        recordEvent(events, event, !!row.legacyId || row.textOnly);
        if (event.type === 'turn-started') {
          if (!event.localAction) {
            row.threadId = entry.work.state().threadId;
            if (!event.git && !row.textOnly) event.expired = availableEvents(id).filter(e => e.expired).map(e => e.turnId);
            const previous = row.lastReview;
            row.lastReview = event.git ? event.snapshotId : null;
            if (previous) void git.discard(row.workspace, previous).catch(() => {});
          }
          if (row.title === '新对话') row.title = (event.text || event.attachments?.[0] || '文件任务').replace(/\s+/g, ' ').slice(0, 56);
        }
        if (event.type === 'approval') entry.pending.add(event.requestId);
        if (event.type === 'approval-resolved') entry.pending.delete(event.requestId);
        row.pending = entry.pending.size > 0;
        if (event.type === 'turn-completed') {
          locks.delete(row.workspace);
          row.running = row.pending = false;
          row.lastUsage = entry.work.state().lastUsage;
          row.unread = activeId !== id;
          row.updatedAt = Date.now();
          if (automationWaiters.has(id)) {
            const response = events.findLast(e => e.type === 'agent-message')?.text;
            const error = events.findLast(e => e.type === 'error' && !e.retrying)?.message;
            automationWaiters.get(id)({ threadId: id, status: event.status,
              summary: error || response || (event.status === 'completed' ? '已完成' : '任务已停止') });
            automationWaiters.delete(id);
          }
          releaseLater(id);
        }
        if (['turn-started', 'turn-completed', 'approval', 'approval-resolved', 'compacted'].includes(event.type)) {
          saveJson(logPath(id), events);
          persist();
          changed();
        }
        onEvent({ ...event, localId: id });
      }
    });
    sessions.set(id, entry);
    releaseLater(id);
    return entry.work;
  }

  function releaseLater(id) {
    const entry = sessions.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (entry.work.state().running) return releaseLater(id);
      sessions.delete(id);
      history.delete(id);
      void entry.work.stop().catch(() => {});
    }, 180000);
    entry.timer.unref();
  }

  function configure(method, key, value, id = activeId) {
    const row = get(id);
    const next = session(id)[method](value);
    row[key] = next[key];
    persist();
    return state(id);
  }
  async function dispatch(input, id, browser) {
    const row = get(id);
    lock(row);
    try {
      row.running = true;
      row.updatedAt = Date.now();
      changed();
      return await session(id).send(input, browser);
    } catch (error) {
      row.running = false;
      locks.delete(row.workspace);
      changed();
      throw error;
    }
  }
  async function compact(id = activeId) {
    return exclusive(id, async row => {
      row.running = true;
      changed();
      try { return await session(id).compact(); }
      finally { row.running = false; changed(); }
    });
  }
  async function importFiles(files, id = activeId) {
    return exclusive(id, async () => {
      const result = await session(id).importFiles(files);
      return { files: result.files, state: state(id) };
    });
  }

  async function review({ scope = 'all', file, localId = activeId } = {}) {
    const row = get(localId);
    if (row.textOnly) return { git: false, timeline: [] };
    if (readOnly(row)) return { git: false, timeline: [], reason: '项目未添加或路径已变化，旧版对话仅供查看' };
    if (row.cleaned) return { git: false, timeline: [], reason: 'Worktree 已合并并清理，对话记录仍可查看' };
    const result = await git.inspect(row.workspace, { scope, file, turnId: row.lastReview });
    if (result.git) return result;
    const events = availableEvents(localId);
    const timeline = events.filter(event => event.type === 'turn-completed' && !event.git && !event.localAction)
      .slice(-(getPreferences().snapshots || 10)).reverse().map(event => {
        const start = events.find(e => e.type === 'turn-started' && e.turnId === event.turnId);
        return { ...event, text: start?.text || start?.attachments?.[0] || row.title };
      });
    return { ...result, timeline };
  }
  async function change(query) {
    return exclusive(query.localId || activeId, row => git.change(row.workspace, { ...query, turnId: row.lastReview }));
  }
  async function undo(turnId, id = activeId) {
    return exclusive(id, async row => {
      const turn = log(id).find(e => e.turnId === turnId && e.type === 'turn-completed');
      if (!turn?.undoable || turn.git) throw new Error('此快照无法撤销');
      if (!hasSnapshot(row.workspace, turn.snapshotId || turnId, path.join(account, 'snapshots'))) {
        throw new Error('快照已过期，当前文件未改变');
      }
      const result = await session(id).undo(turnId, turn.snapshotId);
      if (result.restored) {
        turn.undoable = false;
        turn.undone = true;
        saveJson(logPath(id), log(id));
      }
      return result;
    });
  }
  async function runAutomation(job) {
    const { localId } = create(job.project, { title: job.name, background: true });
    const done = new Promise(resolve => automationWaiters.set(localId, resolve));
    try {
      await dispatch({ text: job.prompt }, localId);
      return await done;
    } catch (error) {
      automationWaiters.delete(localId);
      return { threadId: localId, status: 'failed', summary: error.message };
    }
  }

  async function action(id, name, value) {
    const row = get(id);
    const active = row.running || terminal.running(id);
    if (cleaning.has(id)) throw new Error('正在清理 Worktree');
    if (row.cleaned && name === 'restore') throw new Error('已合并清理的对话只能查看');
    switch (name) {
      case 'pin': case 'unpin':
        row.pinned = name === 'pin';
        break;
      case 'rename': {
        const title = typeof value === 'string' && value.replace(/\s+/g, ' ').trim();
        if (!title || title.length > 80) throw new Error('对话名称需在 1 至 80 字之间');
        row.title = title;
        break;
      }
      case 'copy-id': return row.threadId || row.id;
      case 'copy-summary': {
        const events = log(id);
        const prompt = events.findLast(e => e.type === 'turn-started')?.text || '';
        const response = events.findLast(e => e.type === 'agent-message')?.text || '';
        return [row.title, prompt, response.slice(0, 800)].filter(Boolean).join('\n\n');
      }
      case 'archive': case 'restore':
        if (active) throw new Error('请先结束正在运行的任务');
        row.archived = name === 'archive';
        break;
      case 'delete': {
        if (active && value?.stop !== true) throw new Error('请确认停止运行中的对话后删除');
        const entry = sessions.get(id);
        await terminal.stop(id);
        if (entry) {
          await entry.work.stop();
          clearTimeout(entry.timer);
          sessions.delete(id);
        }
        // Never remove the workspace or a Worktree when deleting a chat.
        if (row.lastReview) await git.discard(row.workspace, row.lastReview);
        fs.rmSync(threadPath(id), { recursive: true, force: true });
        history.delete(id);
        records.delete(id);
        break;
      }
      default: throw new Error('无效的对话操作');
    }
    if (activeId === id && (row.archived || !records.has(id))) {
      const next = list().find(t => !t.archived && t.project === row.project && (t.textOnly || fs.existsSync(get(t.id).workspace)));
      return next ? select(next.id) : create(row.project && !readOnly(row) && fs.existsSync(row.project) ? row.project : null);
    }
    persist();
    changed();
    return { ...state(), threads: list() };
  }

  async function runTerminal(id, text, confirmed) {
    return exclusive(id, async row => {
      const job = terminal.run(id, row.workspace, text, confirmed);
      changed();
      try { return await job; }
      finally { changed(); }
    });
  }

  async function cleanup() {
    if (!account || !getPreferences().cleanupMerged) return;
    for (const row of records.values()) {
      if (!row.worktree || row.cleaned || row.id === activeId || row.running || row.unread ||
          !projectAllowed(row.project) || busyAt(row.workspace) || busyAt(row.project)) continue;
      cleaning.add(row.id);
      try {
        await exclusiveCleanup(row);
      } finally { cleaning.delete(row.id); }
      if (row.cleaned && account) { persist(); changed(); }
    }
  }
  async function exclusiveCleanup(row) {
    locks.add(row.workspace);
    try {
      if (await git.cleanupMerged(row.project, row.worktree)) row.cleaned = row.archived = true;
    } catch { /* Missing, locked or changed worktrees are left alone. */ }
    finally { locks.delete(row.workspace); }
  }
  async function closeWindow() {
    await terminal.stop();
    await Promise.all([...sessions].map(([id, entry]) =>
      !automationWaiters.has(id) || records.get(id)?.pending ? entry.work.interrupt() : undefined));
  }
  function stop() {
    if (stopping) return stopping;
    stopping = shutdown().finally(() => { stopping = null; });
    return stopping;
  }
  async function shutdown() {
    historySync?.stop();
    clearInterval(cleanupTimer);
    automations?.stop();
    await legacy?.stop();
    await terminal.stop();

    const entries = [...sessions.values()];
    await Promise.all(entries.map(entry => entry.work.stop()));
    for (const entry of entries) clearTimeout(entry.timer);
    sessions.clear();
    history.clear();
    records.clear();
    locks.clear();
    account = accountEmail = activeId = skills = automations = legacy = indexExtras = savedIndex = null;
  }

  return { openAccount, create, list, state, ensureDefaultWorkspace, select, setWorkspace,
    setHistorySync(sync) { historySync?.stop(); historySync = sync; attachSync(); },
    resumeSync() { void historySync?.flush(); },
    scanLegacy: () => legacy.scan(), importLegacy: tokens => legacy.importSelected(tokens),
    skills: () => skills, automations: () => automations, cleanup, closeWindow, exclusive, hasMessageLink,
    action, runAutomation, runTerminal, stopTerminal: id => terminal.stop(id),
    useDefaultWorkspace: () => setWorkspace(null), newThread, isolated, review, change, undo, importFiles, busyAt,
    setModel: (value, id) => configure('setModel', 'model', value, id),
    setPermissionMode: (value, id) => configure('setPermissionMode', 'permissionMode', value, id),
    setEffort: (value, id) => configure('setEffort', 'effort', value, id),
    send: (input, id = activeId) => dispatch(input, id, openBrowser),
    compact, interrupt: id => session(id).interrupt(),
    approve: input => session(input.localId).approve(input), stop };
}

module.exports = { createThreads };
