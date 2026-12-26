'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { discoverLegacy, readRollout } = require('./legacy');
const { readJson, saveJson } = require('./storage');
const { MODELS, EFFORTS } = require('./policy');

const stale = () => new Error('旧版记录或登录账号已变化，请重新扫描并选择');

function readThreadIndex(dir) {
  const data = readJson(path.join(dir, 'threads.json'), { threads: [] });
  const valid = row => row && /^[0-9a-f-]{36}$/.test(row.id) && path.isAbsolute(row.workspace || '');
  if (!Array.isArray(data?.threads) || !data.threads.every(valid) ||
      new Set(data.threads.map(row => row.id)).size !== data.threads.length) {
    throw new Error('对话索引异常，已保留原文件');
  }
  return data;
}

// Only IDs are used across accounts. Never look in another user's event log.
// The app holds Electron's single-instance lock for the life of this store.
function reservedIds(root, current) {
  const ids = new Set();
  if (!fs.existsSync(root)) return ids;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!/^[a-f0-9]{24}$/.test(entry.name)) continue;
    if (!entry.isDirectory()) throw new Error('账号目录无效，已暂停迁移');
    const dir = path.join(root, entry.name);
    const data = readThreadIndex(dir);
    for (const row of data.threads) {
      for (const id of [row.id, row.threadId, row.legacyId]) if (typeof id === 'string') ids.add(id.toLowerCase());
    }
    for (const [id, claim] of Object.entries(data.legacyImports || {})) {
      if (dir !== current || claim.state !== 'pending') ids.add(id);
    }
  }
  return ids;
}

// A trusted profile root can have multiple spellings (e.g. Windows 8.3 names).
// Check the actual entries below it, without following links or junctions.
async function verifyPrivateFile(account, relative) {
  let current = account;
  const parts = relative.split(path.sep);
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = await fs.promises.lstat(current);
    if (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) throw stale();
  }
}

async function moveIntoPlace(stage, target) {
  // Windows can keep a newly scanned file locked briefly after close.
  for (let attempt = 0; ; attempt++) {
    if (fs.lstatSync(target, { throwIfNoEntry: false })) throw stale();
    try { return fs.renameSync(stage, target); }
    catch (error) {
      if (attempt === 3 || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
      await delay(50 * (attempt + 1));
    }
  }
}

async function prepare(account, source, claim, prefs) {
  // The original rollout remains untouched. Codex can safely append to the
  // per-thread copy when the user resumes this session for the first time.
  const id = claim.localId;
  if (!/^[a-f0-9-]{36}$/.test(id) || claim.digest !== source.digest) throw stale();
  const target = path.join(account, id);
  const name = path.basename(source.file);
  const [year, month, day] = name.slice(8, 18).split('-');
  const relative = path.join('codex', 'sessions', year, month, day, name);
  const existing = fs.existsSync(target);
  const stage = existing ? target : await fs.promises.mkdtemp(path.join(account, '.legacy-'));
  try {
    const copy = path.join(stage, relative);
    if (existing) {
      // A crash may have happened after the directory rename, before the
      // index commit. Adopt only an exact copy, never repair by overwriting.
      await verifyPrivateFile(account, path.join(id, relative));
    } else {
      await fs.promises.mkdir(path.dirname(copy), { recursive: true, mode: 0o700 });
      await fs.promises.copyFile(source.file, copy, fs.constants.COPYFILE_EXCL);
    }
    const data = await readRollout(copy);
    if (data.id !== source.id || data.digest !== claim.digest) throw stale();
    const events = path.join(stage, 'events.json');
    if (existing) {
      await verifyPrivateFile(account, path.join(id, 'events.json'));
      if (await fs.promises.readFile(events, 'utf8') !== JSON.stringify(data.events)) throw stale();
    } else {
      saveJson(events, data.events);
      await moveIntoPlace(stage, target);
    }
    const first = data.events[0];
    return { id, legacyId: data.id, threadId: data.id,
      title: (first.text || first.attachments[0] || '旧版对话').replace(/\s+/g, ' ').trim().slice(0, 56),
      project: source.project, workspace: source.project || data.workspace,
      model: MODELS.includes(data.model) ? data.model : prefs.model || MODELS[0],
      effort: EFFORTS.includes(data.effort) ? data.effort : prefs.effort || 'medium',
      permissionMode: prefs.permissionMode === 'ask' ? 'ask' : 'auto',
      updatedAt: data.updatedAt, lastUsage: data.lastUsage, archived: source.archived,
      running: false, pending: false, unread: false };
  } finally {
    if (!existing) await fs.promises.rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

function createLegacyImport({ root, account, home, defaultWorkspaceRoot, getProjects, getPreferences,
  claims = {}, commit }) {
  const controller = new AbortController();
  const { signal } = controller;
  let choices = new Map(), active;

  function save(next, rows = []) {
    signal.throwIfAborted();
    commit(next, rows);
    claims = next;
  }

  async function run(tokens) {
    const selected = new Set();
    if (tokens !== undefined) {
      if (!Array.isArray(tokens) || !tokens.length) throw stale();
      for (const token of tokens) {
        const source = choices.get(token);
        if (!source) throw stale();
        selected.add(source);
      }
    }
    const occupied = reservedIds(root, account);
    const scan = await discoverLegacy({ home, defaultWorkspaceRoot, projects: getProjects(),
      skip: id => occupied.has(id), signal });
    signal.throwIfAborted();
    const sources = new Map(scan.candidates.map(source => [source.id, source]));
    if (selected.size) {
      const next = { ...claims };
      for (const source of selected) {
        const fresh = sources.get(source.id);
        if (!fresh || fresh.digest !== source.digest || fresh.project !== source.project ||
            fresh.archived !== source.archived || next[source.id]) throw stale();
        next[source.id] = { state: 'pending', localId: randomUUID(), digest: source.digest };
      }
      // Reserve ownership durably before creating any files. A restart can
      // continue only entries this account has already explicitly accepted.
      save(next);
    }

    const next = { ...claims }, rows = [], pending = [];
    let skipped = scan.skipped;
    choices = new Map();
    for (const source of scan.candidates) {
      signal.throwIfAborted();
      const claim = claims[source.id];
      if (!claim) {
        const token = randomUUID();
        choices.set(token, source);
        pending.push({ token, project: source.project, updatedAt: source.updatedAt,
          turns: source.turns, archived: source.archived, suffix: source.id.slice(-8) });
      } else if (claim.state === 'pending') {
        try {
          rows.push(await prepare(account, source, claim, getPreferences()));
          // Retain this ID even if the user later deletes the imported thread.
          next[source.id] = { state: 'done', localId: claim.localId };
        } catch { skipped++; }
      }
    }
    signal.throwIfAborted();
    if (rows.length) save(next, rows);
    return { pending, imported: rows.length, skipped };
  }

  function execute(tokens) {
    if (active) return Promise.reject(new Error('正在检查旧版对话，请稍后重试'));
    active = run(tokens).finally(() => { active = null; });
    return active;
  }
  return { scan: () => execute(), importSelected: tokens => execute(tokens ?? []),
    async stop() {
      controller.abort();
      choices.clear();
      await active?.catch(() => {});
    } };
}

module.exports = { createLegacyImport, readThreadIndex };
