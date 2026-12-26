'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createGit, parsePatch } = require('../src/main/git');

function repo(t, commit = true) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synthos git-')));
  const cwd = path.join(base, '演示 项目');
  fs.mkdirSync(cwd);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const run = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const write = (file, text) => fs.writeFileSync(path.join(cwd, file), text);
  const read = file => fs.readFileSync(path.join(cwd, file), 'utf8');
  run('init', '-q', '-b', 'main');
  run('config', 'user.name', 'Desktop tests');
  run('config', 'user.email', 'test@example.invalid');
  run('config', 'commit.gpgsign', 'false');
  run('config', 'core.autocrlf', 'false');
  const file = '账单 [1].js';
  const original = Array.from({ length: 30 }, (_, i) => 'line ' + (i + 1)).join('\n') + '\n';
  if (commit) {
    write(file, original);
    run('add', '.');
    run('commit', '-qm', 'base');
  }
  const git = createGit({ root: path.join(base, 'reviews') });
  return { git, cwd, file, original, read, write, run, base };
}

test('unified diff distinguishes header-like content, missing newline markers and empty ranges', () => {
  const diff = parsePatch('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -3,2 +3,3 @@ f\n a\n---old\n+++new\n+b\n\\ No newline at end of file\n@@ -9,0 +11 @@\n+c\n');
  assert.equal(diff.length, 2);
  assert.deepEqual(diff[0].lines.map(x => [x.kind, x.old, x.new, x.text]), [
    ['context', 3, 3, 'a'], ['remove', 4, null, '--old'], ['add', null, 4, '++new'],
    ['add', null, 5, 'b'], ['note', null, null, '\\ No newline at end of file']
  ]);
  assert.equal(diff[1].lines[0].new, 11);
});

test('all changes includes untracked files and index, reverts one hunk and refuses stale or unlisted paths', async t => {
  const { cwd, git, file, original, read, write, run } = repo(t);
  write(file, original.replace('line 2\n', 'two\n').replace('line 28', 'end'));
  write('-opt.txt', 'new\n');
  write('staged.txt', 'staged\n');
  run('add', 'staged.txt');
  const before = run('status', '--porcelain');
  const info = await git.inspect(cwd, { file });
  assert.equal(info.branch, 'main');
  assert.equal(info.files.length, 3);
  assert.equal(info.files.find(x => x.path === 'staged.txt').staged, true);
  assert.equal(info.files.find(x => x.path === file).added, 2);
  assert.equal(info.hunks.length, 2);
  assert.equal(run('status', '--porcelain'), before);
  const input = { file, revision: info.revision, action: 'revert', hunk: 0 };
  await assert.rejects(git.change(cwd, { ...input, file: '../other' }), /文件|路径/);
  await assert.rejects(git.change(cwd, { ...input, hunk: 12 }), /变更块/);
  await git.change(cwd, input);
  assert.equal(read(file), original.replace('line 28', 'end'));
  await assert.rejects(git.change(cwd, input), /刷新/);
  const refresh = await git.inspect(cwd, { file });
  await git.change(cwd, { file, revision: refresh.revision, action: 'revert' });
  assert.equal(read(file), original);
  const untracked = await git.inspect(cwd, { file: '-opt.txt' });
  await git.change(cwd, { file: '-opt.txt', revision: untracked.revision, action: 'revert' });
  assert.equal(fs.existsSync(path.join(cwd, '-opt.txt')), false);
  assert.equal(run('diff', '--cached', '--name-only'), 'staged.txt');
});

test('last turn excludes pre-existing dirty content and restores it without touching the index', async t => {
  const { cwd, git, file, original, read, write, run } = repo(t);
  write(file, 'my own work\n');
  run('add', file);
  write('notes.txt', 'already here\n');
  await git.begin(cwd, 'turn-42');
  write(file, original);
  write('addition.txt', 'agent output\n');
  const changed = await git.finish(cwd, 'turn-42');
  assert.deepEqual(changed, { added: ['addition.txt'], modified: [file], deleted: [] });
  const query = { scope: 'last', turnId: 'turn-42', file };
  const last = await git.inspect(cwd, query);
  assert.equal(last.files.length, 2);
  assert.ok(last.hunks[0].lines.some(x => x.kind === 'remove' && x.text === 'my own work'));
  write(file, 'subsequent edits\n');
  await assert.rejects(git.change(cwd, { ...query, revision: last.revision, action: 'revert' }), /变化|冲突/);
  write(file, original);
  await git.change(cwd, { ...query, revision: last.revision, action: 'revert' });
  assert.equal(read(file), 'my own work\n');
  assert.equal(run('show', ':' + file), 'my own work');
  assert.equal(read('notes.txt'), 'already here\n');
  const addition = await git.inspect(cwd, query);
  assert.equal(addition.files.length, 1);
  await git.change(cwd, { ...query, file: 'addition.txt', revision: addition.revision, action: 'revert' });
  assert.equal(fs.existsSync(path.join(cwd, 'addition.txt')), false);
  assert.equal((await git.inspect(cwd, query)).files.length, 0);
});

test('stage, unstage and commit operate on reviewed paths and the staged set only, including first commit', async t => {
  const { cwd, git, write, run } = repo(t, false);
  write('a.md', 'alpha\n');
  write('b.md', 'beta\n');
  const command = async (action, message) => {
    const { revision } = await git.inspect(cwd, { file: 'a.md' });
    return git.change(cwd, { action, file: 'a.md', revision, message });
  };
  await command('stage');
  assert.equal(run('diff', '--cached', '--name-only'), 'a.md');
  await command('unstage');
  assert.equal(run('diff', '--cached', '--name-only'), '');
  await command('stage');
  const staged = await git.inspect(cwd);
  assert.match(staged.suggestion, /a\.md/);
  await assert.rejects(command('commit', ' '), /提交说明/);
  await command('commit', 'first commit');
  assert.equal(run('log', '-1', '--pretty=%s'), 'first commit');
  assert.equal(run('status', '--porcelain'), '?? b.md');
});

test('worktree is separate, preserves original branch and falls back to snapshot mode outside repository roots', async t => {
  const { cwd, git, base, file, original, read, run } = repo(t);
  const plain = path.join(cwd, 'plain');
  fs.mkdirSync(plain);
  assert.equal((await git.info(plain)).git, false);
  await assert.rejects(git.createWorktree(plain, base), /Git/);
  await assert.rejects(git.createWorktree(cwd, path.join(cwd, 'sub')), /项目/);
  const result = await git.createWorktree(cwd, path.join(base, '隔离 目录'));
  assert.match(result.branch, /^synthos\//);
  assert.equal((await git.info(result.workspace)).branch, result.branch);
  fs.writeFileSync(path.join(result.workspace, file), 'independent');
  assert.equal(read(file), original);
  assert.equal(run('branch', '--show-current'), 'main');
});

test('merged cleanup only removes clean managed worktrees with new commits reachable from their base branch', async t => {
  const { git, cwd, base, run } = repo(t);
  const tree = await git.createWorktree(cwd, path.join(base, 'trees'));
  const inTree = (...args) => execFileSync('git', args, { cwd: tree.workspace, encoding: 'utf8' }).trim();
  assert.equal(await git.cleanupMerged(cwd, tree), false);
  inTree('commit', '--allow-empty', '-qm', 'work');
  assert.equal(await git.cleanupMerged(cwd, tree), false);
  run('merge', '--ff-only', tree.branch);
  const manual = path.join(tree.workspace, 'draft.txt');
  fs.writeFileSync(manual, 'do not delete');
  assert.equal(await git.cleanupMerged(cwd, tree), false);
  fs.unlinkSync(manual);
  assert.equal(await git.cleanupMerged(cwd, { ...tree, branch: 'main' }), false);
  assert.equal(await git.cleanupMerged(cwd, tree), true);
  assert.equal(fs.existsSync(tree.workspace), false);
  assert.equal(run('branch', '--show-current'), 'main');
  assert.ok(run('rev-parse', tree.branch));
});

test('retiring a Git review deletes only its private index and objects', async t => {
  const { cwd, git, file, write, read, run } = repo(t);
  for (const id of ['older', 'current']) {
    await git.begin(cwd, id);
    write(file, id);
    await git.finish(cwd, id);
  }
  await git.discard(cwd, 'older');
  await assert.rejects(git.inspect(cwd, { scope: 'last', turnId: 'older' }), /过期/);
  assert.equal((await git.inspect(cwd, { scope: 'last', turnId: 'current' })).files.length, 1);
  assert.equal(read(file), 'current');
  assert.equal(run('diff', '--cached', '--name-only'), '');
});

test('the staged view shows what will actually be committed, even when the working file matches HEAD', async t => {
  const { cwd, git, file, write, read, run, original } = repo(t);
  write(file, 'ready to commit\n');
  run('add', file);
  write(file, original);
  write('unstaged.txt', 'later\n');
  const all = await git.inspect(cwd, { file });
  assert.equal(all.files.length, 2);
  assert.ok(all.files.find(f => f.path === file).indexOnly);
  assert.equal(all.hunks[0]?.lines.find(l => l.kind === 'add')?.text, 'ready to commit');
  const staged = await git.inspect(cwd, { scope: 'staged' });
  assert.deepEqual(staged.files.map(f => f.path), [file]);
  assert.equal(staged.files[0].added, 1);
  assert.equal(staged.files[0].removed, 30);
  assert.equal(staged.hunks[0].lines.find(l => l.kind === 'add').text, 'ready to commit');
  await assert.rejects(git.change(cwd, { scope: 'staged', revision: staged.revision, file, action: 'revert' }), /取消.*暂存/);
  await git.change(cwd, { scope: 'staged', revision: staged.revision, file, action: 'unstage' });
  assert.equal(read(file), original);
  assert.equal((await git.inspect(cwd, { scope: 'staged' })).files.length, 0);
  assert.deepEqual((await git.inspect(cwd)).files.map(f => f.path), ['unstaged.txt']);
});

test('CRLF files on an autocrlf checkout can revert a single hunk and preserve Windows line endings', async t => {
  const { cwd, git, file, write, read, run, original } = repo(t);
  run('config', 'core.autocrlf', 'true');
  const withCrLf = original.replaceAll('\n', '\r\n');
  write(file, withCrLf.replace('line 1\r\n', 'one\r\n').replace('line 29', 'twenty-nine'));
  const diff = await git.inspect(cwd, { file });
  assert.equal(diff.hunks.length, 2);
  await git.change(cwd, { file, action: 'revert', hunk: 1, revision: diff.revision });
  assert.equal(read(file), withCrLf.replace('line 1\r\n', 'one\r\n'));
});
