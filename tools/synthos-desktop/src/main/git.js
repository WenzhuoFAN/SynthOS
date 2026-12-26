'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { isInsideDir } = require('./workspace');

const digest = text => createHash('sha256').update(text).digest('hex');
const DIFF = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'];
const MAX_PATCH = 4 * 1024 * 1024;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));

function git(cwd, args, { extra = {}, input, maxBuffer = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['--literal-pathspecs', '--no-optional-locks', '-c', 'core.fsmonitor=false',
      '-c', 'color.ui=false', ...args], {
      cwd, windowsHide: true, timeout: 60000, maxBuffer,
      env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', ...extra }
    }, (error, out, stderr) => {
      if (!error) return resolve(out);
      const message = error.code === 'ENOENT' ? '未找到 Git，请检查安装与路径' : stderr.trim().slice(0, 700) || 'Git 操作失败';
      reject(Object.assign(new Error(message), { code: error.code }));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function parsePatch(patch) {
  const hunks = [];
  let hunk, before, after;
  for (const line of patch.split('\n')) {
    const found = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (found) {
      before = Number(found[1]);
      after = Number(found[2]);
      hunk = { header: line, lines: [] };
      hunks.push(hunk);
    } else if (hunk && line) {
      const kind = ({ ' ': 'context', '-': 'remove', '+': 'add', '\\': 'note' })[line[0]];
      if (!kind) continue;
      hunk.lines.push({ kind, old: ' -'.includes(line[0]) ? before++ : null,
        new: ' +'.includes(line[0]) ? after++ : null, text: kind === 'note' ? line : line.slice(1).replace(/\r$/, '') });
    }
  }
  return hunks;
}

function statuses(output) {
  const fields = output.split('\0');
  const result = new Map();
  for (let i = 0; i < fields.length - 1; i += 2) result.set(fields[i + 1], fields[i]);
  return result;
}

function stats(output) {
  const result = new Map();
  for (const entry of output.split('\0')) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
    if (match) result.set(match[3], { added: Number(match[1]) || 0, removed: Number(match[2]) || 0, binary: match[1] === '-' });
  }
  return result;
}

function checkFile(file) {
  if (typeof file !== 'string' || !file || /[\\\0]/.test(file) || path.win32.isAbsolute(file) ||
    file.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git')) throw new Error('无效文件路径');
}

async function info(cwd) {
  // Never discover the enclosing repository of a folder the user picked.
  if (!cwd || !await fs.lstat(path.join(cwd, '.git')).catch(() => null)) return { git: false };
  try {
    const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).trimEnd();
    if (await fs.realpath(root) !== await fs.realpath(cwd)) return { git: false };
    const branch = (await git(cwd, ['symbolic-ref', '-q', '--short', 'HEAD'])
      .catch(() => git(cwd, ['rev-parse', '--short', 'HEAD']))).trim();
    return { git: true, branch };
  } catch (error) {
    return { git: false, reason: error.message };
  }
}

async function createWorktree(cwd, parent) {
  const source = await info(cwd);
  if (!source.git) throw new Error('请选择 Git 仓库根目录');
  if (isInsideDir(cwd, parent)) throw new Error('请将 Worktree 存放在项目目录外');
  await fs.mkdir(parent, { recursive: true });
  parent = await fs.realpath(parent);
  if (isInsideDir(cwd, parent)) throw new Error('请将 Worktree 存放在项目目录外');
  const id = randomUUID().slice(0, 10);
  const branch = 'synthos/' + id;
  const workspace = path.join(parent, path.basename(cwd).slice(0, 36) + '-' + id);
  const baseCommit = (await git(cwd, ['rev-parse', '--verify', 'HEAD'])).trim();
  await git(cwd, ['worktree', 'add', '-b', branch, '--', workspace, baseCommit]);
  return { workspace: await fs.realpath(workspace), branch, baseBranch: source.branch, baseCommit };
}

async function cleanupMerged(cwd, tree) {
  if (!tree || !/^synthos\/[0-9a-f-]{10}$/.test(tree.branch) || !tree.baseBranch || !tree.baseCommit ||
    !tree.workspace || tree.workspace === cwd) return false;
  const location = await info(tree.workspace);
  if (!location.git || location.branch !== tree.branch) return false;
  // Verify repository membership, a non-empty history relative to creation,
  // actual merge into the original branch, and cleanliness including ignored files.
  const ref = 'refs/heads/' + tree.branch;
  const head = (await git(tree.workspace, ['rev-parse', 'HEAD'])).trim();
  if (head === tree.baseCommit || (await git(cwd, ['rev-parse', '--verify', ref])).trim() !== head) return false;
  const worktrees = (await git(cwd, ['worktree', 'list', '--porcelain', '-z'])).split('\0\0');
  const match = worktrees.find(block => block.split('\0').includes('branch ' + ref));
  if (!match || !match.split('\0').includes('HEAD ' + head) ||
    await fs.realpath(match.split('\0')[0].slice(9)) !== tree.workspace) return false;
  try {
    await git(cwd, ['merge-base', '--is-ancestor', head, 'refs/heads/' + tree.baseBranch]);
  } catch { return false; }
  if (await git(tree.workspace, ['status', '--porcelain', '-z', '--ignored', '--untracked-files=all'])) return false;
  await git(cwd, ['worktree', 'remove', '--', tree.workspace]);
  return true;
}

function createGit({ root }) {
  function folder(cwd, id) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id || '')) throw new Error('无效的回合 ID');
    if (isInsideDir(cwd, root)) throw new Error('工作区不能包含审查数据目录');
    return path.join(root, digest(cwd).slice(0, 20), id);
  }

  // Both the index AND new loose objects live in app data. Inspecting a diff
  // must never stage the user's edits or change their repository object store.
  async function context(cwd, dir) {
    const objects = (await git(cwd, ['rev-parse', '--git-path', 'objects'])).trimEnd();
    const extra = { GIT_INDEX_FILE: path.join(dir, 'index'), GIT_OBJECT_DIRECTORY: path.join(dir, 'objects'),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: path.resolve(cwd, objects) };
    await fs.mkdir(extra.GIT_OBJECT_DIRECTORY, { recursive: true, mode: 0o700 });
    const run = (...args) => git(cwd, args, { extra });
    const capture = async () => {
      const head = await run('rev-parse', '--verify', '-q', 'HEAD^{tree}').catch(error => {
        if (error.code !== 1) throw error;
        return '';
      });
      await run('read-tree', head.trim() || '--empty');
      const base = head.trim() || (await run('write-tree')).trim();
      await run('add', '-A', '--', '.');
      const tree = (await run('write-tree')).trim();
      return { base, tree };
    };
    return { capture, run, extra };
  }

  const save = async (dir, data) => {
    const temp = path.join(dir, 'turn.tmp');
    await fs.writeFile(temp, JSON.stringify(data), { mode: 0o600 });
    await fs.rename(temp, path.join(dir, 'turn.json'));
  };
  async function load(dir) {
    const json = await fs.readFile(path.join(dir, 'turn.json'), 'utf8').catch(() => { throw new Error('上一轮快照已过期'); });
    const data = JSON.parse(json);
    if (![data.before, data.after].every(id => /^[a-f0-9]{40,64}$/.test(id))) throw new Error('无效的审查记录');
    return data;
  }

  async function discard(cwd, id) {
    await fs.rm(folder(cwd, id), { recursive: true, force: true });
  }
  async function begin(cwd, id) {
    const dir = folder(cwd, id);
    const { capture } = await context(cwd, dir);
    const { tree } = await capture();
    await save(dir, { before: tree, after: tree });
  }
  async function finish(cwd, id) {
    const dir = folder(cwd, id);
    const { capture, run } = await context(cwd, dir);
    const { before } = await load(dir);
    const { tree: after } = await capture();
    await save(dir, { before, after });
    const changed = { added: [], modified: [], deleted: [] };
    for (const [file, type] of statuses(await run(...DIFF, '--name-status', '-z', before, after, '--'))) {
      changed[type === 'A' ? 'added' : type === 'D' ? 'deleted' : 'modified'].push(file);
    }
    return changed;
  }

  async function withTrees(cwd, query, callback) {
    const last = query.scope === 'last';
    const stagedOnly = query.scope === 'staged';
    const dir = stagedOnly ? null : folder(cwd, last ? query.turnId : 'inspect-' + randomUUID());
    try {
      const saved = last && await load(dir);
      const ctx = stagedOnly ? {} : await context(cwd, dir);
      let before, after;
      if (last) ({ before, after } = saved);
      else if (!stagedOnly) ({ base: before, tree: after } = await ctx.capture());
      const diff = (...flags) => stagedOnly
        ? git(cwd, [...DIFF, '--cached', ...flags, '--'])
        : ctx.run(...DIFF, ...flags, before, after, '--');
      const [names, counts, stagedOutput] = await Promise.all([
        diff('--name-status', '-z'), diff('--numstat', '-z'),
        git(cwd, [...DIFF, '--cached', '--raw', '--no-abbrev', '-z', '--'])
      ]);
      const edits = statuses(names);
      const sizes = stats(counts);
      const index = statuses(stagedOutput);
      const staged = [...index.keys()];
      // A staged edit can be cancelled out in the working tree. Show the
      // staged patch in that case, never a misleading empty diff.
      if (!last && !stagedOnly && staged.some(name => !edits.has(name))) {
        const cached = stats(await git(cwd, [...DIFF, '--cached', '--numstat', '-z', '--']));
        for (const name of staged) if (!edits.has(name)) sizes.set(name, cached.get(name));
      }
      const paths = new Set([...edits.keys(), ...(last ? [] : staged)]);
      const files = [...paths].map(file => ({
        path: file, type: edits.get(file) || 'M', staged: index.has(file), indexOnly: !edits.has(file),
        ...(sizes.get(file) || { added: 0, removed: 0 })
      }));
      const revision = digest([query.scope || 'all', before, after, stagedOutput].join('\0'));
      const kinds = new Set([...index.values()].map(raw => raw.split(' ').at(-1)));
      const verb = kinds.size === 1 && kinds.has('A') ? '新增 ' : kinds.size === 1 && kinds.has('D') ? '移除 ' : '更新 ';
      const suggestion = staged.length ? verb + staged.slice(0, 3).map(s => path.basename(s)).join('、') +
        (staged.length > 3 ? ' 等 ' + staged.length + ' 个文件' : '') : '';
      const patchFor = file => {
        const cached = stagedOnly || !edits.has(file);
        return git(cwd, [...DIFF, '--binary', '--full-index', ...(cached ? ['--cached'] : [before, after]), '--', file],
          { extra: cached ? {} : ctx.extra, maxBuffer: MAX_PATCH });
      };
      return await callback({ ...ctx, dir, before, after, last, patchFor, view: { files, staged, revision, suggestion } });
    } finally {
      if (!last && dir) await fs.rm(dir, { recursive: true, force: true });
    }
  }

  async function inspect(cwd, query = {}) {
    const repo = await info(cwd);
    if (!repo.git || (query.scope === 'last' && !query.turnId)) return { ...repo, files: [], hunks: [], staged: [] };
    return withTrees(cwd, query, async ({ view, patchFor }) => {
      const selected = view.files.find(f => f.path === query.file) || view.files[0];
      const result = { ...repo, ...view, file: selected?.path, hunks: [] };
      if (!selected) return result;
      checkFile(selected.path);
      try {
        const patch = await patchFor(selected.path);
        if (selected.binary) result.note = '二进制文件';
        else if (patch.length > 600000 || patch.split('\n').length > 6000) result.note = '文件过大，已省略预览';
        else result.hunks = parsePatch(patch);
      } catch (error) {
        if (error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
        result.note = '补丁过大，请在编辑器中审查';
        result.tooLarge = true;
      }
      return result;
    });
  }

  async function change(cwd, query) {
    if (!(await info(cwd)).git) throw new Error('请选择 Git 仓库根目录');
    const { action, file, hunk, message } = query;
    if (action !== 'commit') checkFile(file);
    return withTrees(cwd, query, async ({ dir, view, run, capture, patchFor, last, before, after }) => {
      if (query.revision !== view.revision) throw new Error('变更已经更新，请刷新后重试');
      if (action === 'commit') {
        if (!view.staged.length) throw new Error('请先暂存要提交的文件');
        if (typeof message !== 'string' || !message.trim() || message.length > 4000) throw new Error('请输入有效的提交说明');
        await git(cwd, ['commit', '-m', message.trim()]);
        return true;
      }
      const selected = view.files.find(f => f.path === file);
      if (!selected) throw new Error('文件不在变更列表中');
      if (last) {
        const { tree } = await capture();
        if (await run(...DIFF, '--name-only', after, tree, '--', file)) throw new Error('回合结束后文件发生变化，请先解决冲突');
      }
      if (action === 'stage' && query.scope === 'staged') throw new Error('请在全部未提交更改中暂存');
      if (action === 'stage') return git(cwd, ['add', '-A', '--', file]);
      if (action === 'unstage') return git(cwd, ['reset', '-q', '--', file]);
      if (action !== 'revert') throw new Error('无效的 Git 操作');
      if (!last && selected.staged) throw new Error('请先取消该文件的暂存再还原');
      let patch = await patchFor(file);
      if (hunk != null) {
        const [header, ...parts] = patch.split(/(?=^@@ -)/m);
        if (!Number.isInteger(hunk) || !parts[hunk]) throw new Error('无效变更块');
        if (parts.length > 1) patch = header.replace(/^(?:old|new) mode .*\n/gm, '') + parts[hunk];
      }
      if (!patch || patch.includes('\ufffd')) throw new Error('无法安全还原此补丁');
      const args = ['apply', '--reverse', '--whitespace=nowarn'];
      await git(cwd, [...args, '--check', '-'], { input: patch });
      await git(cwd, [...args, '-'], { input: patch });
      if (last) {
        // Update only this file in the review, never absorb unrelated user edits.
        const { tree } = await capture();
        await run('read-tree', after);
        await run('restore', '--staged', '--source=' + tree, '--', file);
        await save(dir, { before, after: (await run('write-tree')).trim() });
      }
      return true;
    });
  }
  return { info, inspect, change, begin, finish, discard, createWorktree, cleanupMerged };
}

module.exports = { createGit, parsePatch, git };
