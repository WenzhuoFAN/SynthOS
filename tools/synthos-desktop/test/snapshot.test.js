'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { takeSnapshot, diffSnapshot, finishSnapshot, restoreSnapshot, estimateWorkspaceSize, diff } = require('../src/main/snapshot');

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(__dirname, '.snapshot-'));
  const workspace = path.join(dir, 'work');
  const root = path.join(dir, 'snapshots');
  await fs.mkdir(workspace);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(workspace, 'sub'));
  await fs.writeFile(path.join(workspace, 'a'), 'initial');
  await fs.writeFile(path.join(workspace, 'sub/b'), 'deleted');
  return { workspace, root };
}
const hash = async file => crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');

test('snapshot reports added, modified, deleted and restores identical hashes', async t => {
  const { workspace, root } = await setup(t);
  const a = path.join(workspace, 'a'), b = path.join(workspace, 'sub/b'), c = path.join(workspace, 'c');
  const before = [await hash(a), await hash(b)];
  await takeSnapshot(workspace, 'turn-1', { root });
  await fs.writeFile(a, 'changed');
  await fs.unlink(b);
  await fs.writeFile(c, 'added');
  const expected = { added: ['c'], modified: ['a'], deleted: ['sub/b'] };
  assert.deepEqual(await diffSnapshot(workspace, 'turn-1', { root }), expected);
  assert.deepEqual(await finishSnapshot(workspace, 'turn-1', { root }), expected);
  assert.deepEqual(await restoreSnapshot(workspace, 'turn-1', { root }), { restored: true, conflicts: [] });
  assert.deepEqual([await hash(a), await hash(b)], before);
  await assert.rejects(fs.stat(c), { code: 'ENOENT' });
});

test('snapshot refuses to overwrite post-turn edits', async t => {
  const { workspace, root } = await setup(t);
  const file = path.join(workspace, 'a');
  await takeSnapshot(workspace, 'turn-3', { root });
  await fs.writeFile(file, 'changed by task');
  await finishSnapshot(workspace, 'turn-3', { root });
  await fs.writeFile(file, 'changed by user');
  assert.deepEqual(await restoreSnapshot(workspace, 'turn-3', { root }), { restored: false, conflicts: ['a'] });
  assert.equal(await fs.readFile(file, 'utf8'), 'changed by user');
});

test('undo after the agent replaced a folder with a symlink never writes outside the workspace', async () => {
  const fsSync = require('node:fs'); const fsp = require('node:fs/promises'); const os = require('node:os'); const pathMod = require('node:path');
  const { takeSnapshot, finishSnapshot, restoreSnapshot } = require('../src/main/snapshot');
  const base = fsSync.realpathSync(fsSync.mkdtempSync(pathMod.join(os.tmpdir(), 'sd-snap-link-')));
  const ws = pathMod.join(base, 'ws'), outside = pathMod.join(base, 'outside'), root = pathMod.join(base, 'snaps');
  fsSync.mkdirSync(pathMod.join(ws, 'docs'), { recursive: true }); fsSync.mkdirSync(outside);
  fsSync.writeFileSync(pathMod.join(ws, 'docs', 'a.txt'), 'original');
  fsSync.writeFileSync(pathMod.join(outside, 'a.txt'), 'outside-untouched');
  await takeSnapshot(ws, 't1', { root });
  await fsp.rm(pathMod.join(ws, 'docs'), { recursive: true });
  if (process.platform === 'win32') fsSync.symlinkSync(outside, pathMod.join(ws, 'docs'), 'junction');
  else fsSync.symlinkSync(outside, pathMod.join(ws, 'docs'));
  await finishSnapshot(ws, 't1', { root });
  const result = await restoreSnapshot(ws, 't1', { root });
  assert.equal(result.restored, true);
  assert.equal(fsSync.lstatSync(pathMod.join(ws, 'docs')).isDirectory(), true);
  assert.equal(fsSync.readFileSync(pathMod.join(ws, 'docs', 'a.txt'), 'utf8'), 'original');
  assert.equal(fsSync.readFileSync(pathMod.join(outside, 'a.txt'), 'utf8'), 'outside-untouched');
  fsSync.rmSync(base, { recursive: true, force: true });
});

test('snapshots and restores file symlinks without following them', async t => {
  const { workspace, root } = await setup(t);
  const outside = path.join(path.dirname(workspace), 'outside-target.txt');
  await fs.writeFile(outside, 'outside');
  const link = path.join(workspace, 'link.txt');
  try {
    await fs.symlink(outside, link, 'file');
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'UNKNOWN') {
      t.skip('当前环境不允许创建文件符号链接：' + error.code);
      return;
    }
    throw error;
  }
  await takeSnapshot(workspace, 'turn-link', { root });
  await fs.unlink(link);
  await fs.writeFile(link, 'replaced');
  await finishSnapshot(workspace, 'turn-link', { root });
  assert.deepEqual(await restoreSnapshot(workspace, 'turn-link', { root, retryDelayMs: 1 }), { restored: true, conflicts: [] });
  assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
  assert.equal(await fs.readlink(link), outside);
  assert.equal(await fs.readFile(outside, 'utf8'), 'outside');
});

test('restore overwrites read-only workspace files', async t => {
  const { workspace, root } = await setup(t);
  const file = path.join(workspace, 'a');
  await takeSnapshot(workspace, 'turn-readonly', { root });
  await fs.writeFile(file, 'changed');
  await fs.chmod(file, 0o444);
  await finishSnapshot(workspace, 'turn-readonly', { root });
  assert.deepEqual(await restoreSnapshot(workspace, 'turn-readonly', { root, retryDelayMs: 1 }), { restored: true, conflicts: [] });
  assert.equal(await fs.readFile(file, 'utf8'), 'initial');
});

test('estimateWorkspaceSize reports size, files and limit status', async t => {
  const { workspace } = await setup(t);
  const expectedBytes = Buffer.byteLength('initial') + Buffer.byteLength('deleted');
  const defaults = await estimateWorkspaceSize(workspace);
  assert.equal(defaults.bytes, expectedBytes);
  assert.equal(defaults.files, 2);
  assert.equal(defaults.exceedsLimit, false);
  if (process.platform === 'win32') assert.equal(defaults.limitLabel, '1 GiB / 10000 个文件');
  else assert.equal(defaults.limitLabel, '2 GiB / 20000 个文件');

  const overBytes = await estimateWorkspaceSize(workspace, { maxBytes: 5, maxFiles: 100 });
  assert.equal(overBytes.exceedsLimit, true);
  assert.match(overBytes.limitLabel, /5 B/);
  const overFiles = await estimateWorkspaceSize(workspace, { maxBytes: 1024 * 1024, maxFiles: 1 });
  assert.equal(overFiles.exceedsLimit, true);
  assert.match(overFiles.limitLabel, /1 个文件/);
});

test('restore refuses to write through a parent junction or symlink pointing outside', async t => {
  const fsSync = require('node:fs');
  const { workspace, root } = await setup(t);
  const docs = path.join(workspace, 'docs');
  await fs.mkdir(docs);
  await fs.writeFile(path.join(docs, 'a.txt'), 'original');
  await takeSnapshot(workspace, 'turn-outside', { root });
  await fs.writeFile(path.join(docs, 'a.txt'), 'changed');
  await finishSnapshot(workspace, 'turn-outside', { root });

  const outside = path.join(path.dirname(workspace), 'outside-docs');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'a.txt'), 'outside-untouched');
  await fs.rm(docs, { recursive: true, force: true });
  if (process.platform === 'win32') fsSync.symlinkSync(outside, docs, 'junction');
  else fsSync.symlinkSync(outside, docs);

  const result = await restoreSnapshot(workspace, 'turn-outside', { root, retryDelayMs: 1 });
  assert.equal(result.restored, false);
  assert.ok(result.conflicts.includes('docs') || result.conflicts.includes('docs/a.txt'));
  assert.equal(await fs.readFile(path.join(outside, 'a.txt'), 'utf8'), 'outside-untouched');
  assert.deepEqual(await fs.readdir(outside), ['a.txt']);
  if (process.platform === 'win32') await fs.rmdir(docs).catch(() => {});
  else await fs.unlink(docs).catch(() => {});
});

test('case-insensitive diff treats A.txt and a.txt as the same path', () => {
  const before = {
    'sub/A.txt': { type: 'file', size: 3, mtimeMs: 1, mode: 0o644, sha256: 'aaa' },
    'only.txt': { type: 'file', size: 1, mtimeMs: 1, mode: 0o644, sha256: 'bbb' },
  };
  const after = {
    'sub/a.txt': { type: 'file', size: 3, mtimeMs: 1, mode: 0o644, sha256: 'aaa' },
    'only.txt': { type: 'file', size: 1, mtimeMs: 1, mode: 0o644, sha256: 'bbb' },
  };
  assert.deepEqual(diff(before, after, { caseInsensitive: true }), { added: [], modified: ['sub/a.txt'], deleted: [] });
  assert.deepEqual(diff(before, after, { caseInsensitive: false }), { added: ['sub/a.txt'], modified: [], deleted: ['sub/A.txt'] });
  const changed = { ...after, 'sub/a.txt': { ...after['sub/a.txt'], size: 4, sha256: 'ccc' } };
  assert.deepEqual(diff(before, changed, { caseInsensitive: true }), { added: [], modified: ['sub/a.txt'], deleted: [] });
});

test('case-only renames are recorded as modifications and restored on Windows', async t => {
  if (process.platform !== 'win32') {
    t.skip('大小写不敏感文件系统仅在 Windows 上验证');
    return;
  }
  const { workspace, root } = await setup(t);
  const upper = path.join(workspace, 'A.txt');
  await fs.writeFile(upper, 'upper');
  await takeSnapshot(workspace, 'turn-case', { root });
  const temp = path.join(workspace, 'rename-tmp');
  await fs.rename(upper, temp);
  await fs.rename(temp, path.join(workspace, 'a.txt'));
  const changes = await finishSnapshot(workspace, 'turn-case', { root });
  assert.deepEqual(changes.added, []);
  assert.deepEqual(changes.deleted, []);
  assert.deepEqual(changes.modified, ['a.txt']);
  assert.deepEqual(await restoreSnapshot(workspace, 'turn-case', { root, retryDelayMs: 1 }), { restored: true, conflicts: [] });
  const names = await fs.readdir(workspace);
  assert.ok(names.includes('A.txt'));
  assert.ok(!names.includes('a.txt'));
  assert.equal(await fs.readFile(upper, 'utf8'), 'upper');
});

test('custom retention keeps the newest finished restore points', async t => {
  const fs = require('node:fs/promises');
  const root = await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'retain-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = require('node:path').join(root, 'project');
  await fs.mkdir(dir);
  for (let i = 1; i <= 3; i++) {
    await takeSnapshot(dir, 'turn-' + i, { root, keep: 2 });
    await fs.writeFile(require('node:path').join(dir, 'out'), String(i));
    await finishSnapshot(dir, 'turn-' + i, { root, keep: 2 });
  }
  await assert.rejects(restoreSnapshot(dir, 'turn-1', { root }));
  assert.equal((await restoreSnapshot(dir, 'turn-3', { root })).restored, true);
  assert.equal((await restoreSnapshot(dir, 'turn-2', { root })).restored, true);
});
