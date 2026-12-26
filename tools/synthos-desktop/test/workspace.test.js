'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {
  formatSessionName,
  createDefaultSessionDir,
  isDirectoryEmpty,
  sanitizeImportFileName,
  validateWorkspaceRelativePath,
  resolveRevealTarget,
  copyFilesIntoWorkspace
} = require('../src/main/workspace');
const { createWork } = require('../src/main/work');

async function makeTempDir(t, prefix = '.workspace-test-') {
  const dir = await fs.mkdtemp(path.join(__dirname, prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeLongWorkspace(baseDir) {
  let root = path.join(baseDir, 'long-root');
  await fs.mkdir(root, { recursive: true });
  let index = 0;
  while (root.length < 200) {
    root = path.join(root, `segment-${index++}-${'p'.repeat(12)}`);
    await fs.mkdir(root, { recursive: true });
  }
  return fs.realpath(root);
}

async function createHarness(t, { useDefaultWorkspace = false } = {}) {
  const dir = await fs.mkdtemp(path.join(__dirname, '.workspace-work-'));
  const defaultWorkspaceRoot = useDefaultWorkspace ? path.join(dir, 'default-workspace') : null;
  const events = [];
  const listeners = new Set();
  const fakeServer = path.join(__dirname, 'fixtures', 'fake-app-server');
  const codexOpts = process.platform === 'win32'
    ? { codexPath: process.execPath, codexArgs: [fakeServer] }
    : { codexPath: fakeServer };
  const work = createWork({
    ...codexOpts,
    codexHome: path.join(dir, 'codex'),
    snapshotRoot: path.join(dir, 'snapshots'),
    proxy: { start: async () => ({ port: 12345, localKey: 'fake' }) },
    defaultWorkspaceRoot,
    onEvent: event => {
      events.push(event);
      for (const listener of [...listeners]) listener(event);
    }
  });
  t.after(async () => {
    await work.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  function waitFor(type, from = 0) {
    return new Promise((resolve, reject) => {
      for (let index = from; index < events.length; index++) {
        if (events[index].type === type) return resolve(events[index]);
      }
      const timer = setTimeout(() => {
        listeners.delete(listener);
        reject(new Error(`等待事件超时：${type}`));
      }, 15000);
      const listener = event => {
        if (event.type !== type) return;
        clearTimeout(timer);
        listeners.delete(listener);
        resolve(event);
      };
      listeners.add(listener);
    });
  }
  return { dir, defaultWorkspaceRoot, events, work, waitFor };
}

async function runNormalTurn(harness, sendArgs, from) {
  const startedPromise = harness.waitFor('turn-started', from);
  const approvalPromise = harness.waitFor('approval', from);
  const completedPromise = harness.waitFor('turn-completed', from);
  const { turnId } = await harness.work.send(sendArgs);
  const started = await startedPromise;
  const approval = await approvalPromise;
  assert.equal(approval.turnId, turnId);
  assert.equal(harness.work.approve({ requestId: approval.requestId, decision: 'accept' }), true);
  const completed = await completedPromise;
  assert.equal(completed.turnId, turnId);
  return { turnId, started, approval, completed };
}

test('formatSessionName formats local session timestamps as session-YYYYMMDD-HHmmss', () => {
  assert.equal(formatSessionName(new Date(2025, 0, 2, 3, 4, 5)), 'session-20250102-030405');
  assert.equal(formatSessionName(new Date(2024, 10, 9, 8, 7, 6).getTime()), 'session-20241109-080706');
  assert.equal(formatSessionName(new Date(2024, 11, 31, 23, 59, 58)), 'session-20241231-235958');
});

test('createDefaultSessionDir creates root and increments same-second session directories without overwriting', async t => {
  const dir = await makeTempDir(t);
  const root = path.join(dir, 'nested', 'root');
  const now = new Date(2025, 5, 7, 8, 9, 10);
  const baseName = 'session-20250607-080910';

  const first = createDefaultSessionDir(root, { now });
  const realRoot = await fs.realpath(root);
  assert.equal((await fs.stat(root)).isDirectory(), true);
  assert.equal(first, path.join(realRoot, baseName));
  assert.equal((await fs.stat(first)).isDirectory(), true);
  await fs.writeFile(path.join(first, 'marker.txt'), 'keep me');

  const second = createDefaultSessionDir(root, { now });
  assert.equal(second, path.join(realRoot, `${baseName}-2`));
  assert.notEqual(second, first);
  assert.equal((await fs.stat(second)).isDirectory(), true);

  const third = createDefaultSessionDir(root, { now });
  assert.equal(third, path.join(realRoot, `${baseName}-3`));
  assert.notEqual(third, second);
  assert.equal((await fs.stat(third)).isDirectory(), true);
  assert.equal(await fs.readFile(path.join(first, 'marker.txt'), 'utf8'), 'keep me');
});

test('isDirectoryEmpty distinguishes empty and non-empty directories', async t => {
  const dir = await makeTempDir(t);
  const empty = path.join(dir, 'empty');
  await fs.mkdir(empty);
  assert.equal(isDirectoryEmpty(empty), true);

  await fs.writeFile(path.join(empty, 'file.txt'), 'x');
  assert.equal(isDirectoryEmpty(empty), false);

  await fs.rm(path.join(empty, 'file.txt'));
  await fs.mkdir(path.join(empty, 'sub'));
  assert.equal(isDirectoryEmpty(empty), false);
  await fs.rm(path.join(empty, 'sub'), { recursive: true });
  assert.equal(isDirectoryEmpty(empty), true);
});

test('copyFilesIntoWorkspace copies external files and workspace edits do not touch originals', async t => {
  const dir = await makeTempDir(t);
  const workspace = path.join(dir, 'workspace');
  const externalDir = path.join(dir, 'external');
  await fs.mkdir(workspace);
  await fs.mkdir(externalDir);
  const source = path.join(externalDir, 'notes.txt');
  const original = '原始内容 v1';
  await fs.writeFile(source, original);

  const imported = await copyFilesIntoWorkspace(workspace, [source]);
  assert.equal(imported.length, 1);
  assert.equal(imported[0].name, 'notes.txt');
  assert.equal(imported[0].relativePath, 'notes.txt');
  assert.equal(imported[0].size, Buffer.byteLength(original));
  assert.equal(imported[0].copied, true);

  const copied = path.join(workspace, 'notes.txt');
  assert.equal(await fs.readFile(copied, 'utf8'), original);
  await fs.writeFile(copied, '修改后的工作区副本');
  assert.equal(await fs.readFile(source, 'utf8'), original);
  assert.equal(await fs.readFile(copied, 'utf8'), '修改后的工作区副本');
});

test('copyFilesIntoWorkspace renames conflicting names with numbered suffixes and avoids case-insensitive collisions', async t => {
  const dir = await makeTempDir(t);
  const workspace = path.join(dir, 'workspace');
  const incomingDir = path.join(dir, 'incoming');
  const caseDir = path.join(dir, 'case-incoming');
  await fs.mkdir(workspace);
  await fs.mkdir(incomingDir);
  await fs.mkdir(caseDir);

  await fs.writeFile(path.join(workspace, 'report.xlsx'), 'existing report');
  const incoming = path.join(incomingDir, 'report.xlsx');
  await fs.writeFile(incoming, 'incoming report');

  const first = await copyFilesIntoWorkspace(workspace, [incoming]);
  assert.equal(first[0].name, 'report (1).xlsx');
  assert.equal(first[0].relativePath, 'report (1).xlsx');
  assert.equal(first[0].copied, true);
  assert.equal(await fs.readFile(path.join(workspace, 'report.xlsx'), 'utf8'), 'existing report');
  assert.equal(await fs.readFile(path.join(workspace, 'report (1).xlsx'), 'utf8'), 'incoming report');

  const second = await copyFilesIntoWorkspace(workspace, [incoming]);
  assert.equal(second[0].name, 'report (2).xlsx');
  assert.equal(second[0].relativePath, 'report (2).xlsx');
  assert.equal(second[0].copied, true);
  assert.equal(await fs.readFile(path.join(workspace, 'report.xlsx'), 'utf8'), 'existing report');

  await fs.writeFile(path.join(workspace, 'Report.txt'), 'UPPER');
  const lowerSource = path.join(caseDir, 'report.txt');
  await fs.writeFile(lowerSource, 'lower');
  const caseResult = await copyFilesIntoWorkspace(workspace, [lowerSource]);
  assert.equal(caseResult[0].name, 'report (1).txt');
  assert.equal(caseResult[0].relativePath, 'report (1).txt');
  assert.equal(await fs.readFile(path.join(workspace, 'Report.txt'), 'utf8'), 'UPPER');
  assert.equal(await fs.readFile(path.join(workspace, 'report (1).txt'), 'utf8'), 'lower');
});

test('copyFilesIntoWorkspace returns existing workspace files without copying again', async t => {
  const dir = await makeTempDir(t);
  const workspace = path.join(dir, 'workspace');
  await fs.mkdir(path.join(workspace, 'docs'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'top.txt'), 'top');
  await fs.writeFile(path.join(workspace, 'docs', 'note.txt'), 'inside');

  const nested = await copyFilesIntoWorkspace(workspace, [path.join(workspace, 'docs', 'note.txt')]);
  assert.deepEqual(nested, [{
    name: 'note.txt',
    relativePath: 'docs/note.txt',
    size: Buffer.byteLength('inside'),
    copied: false
  }]);

  const top = await copyFilesIntoWorkspace(workspace, [path.join(workspace, 'top.txt')]);
  assert.deepEqual(top, [{
    name: 'top.txt',
    relativePath: 'top.txt',
    size: Buffer.byteLength('top'),
    copied: false
  }]);
  assert.deepEqual((await fs.readdir(workspace)).sort(), ['docs', 'top.txt']);
});

test('copyFilesIntoWorkspace rejects directories, oversized files, batch limits and workspace snapshot limits', async t => {
  const dir = await makeTempDir(t);
  const workspace = path.join(dir, 'workspace');
  const externalDir = path.join(dir, 'external');
  await fs.mkdir(workspace);
  await fs.mkdir(externalDir);
  const seed = path.join(workspace, 'seed.txt');
  await fs.writeFile(seed, '12345');

  const folder = path.join(externalDir, 'folder');
  await fs.mkdir(folder);
  await assert.rejects(copyFilesIntoWorkspace(workspace, [folder]), /仅支持拖入普通文件/);

  const big = path.join(externalDir, 'big.txt');
  await fs.writeFile(big, 'x'.repeat(20));
  await assert.rejects(copyFilesIntoWorkspace(workspace, [big], { maxFileBytes: 10 }), /文件过大/);

  const a = path.join(externalDir, 'a.txt');
  const b = path.join(externalDir, 'b.txt');
  await fs.writeFile(a, '1234567890');
  await fs.writeFile(b, 'b');
  await assert.rejects(copyFilesIntoWorkspace(workspace, [a, b], { maxBatchFiles: 1 }), /单次最多添加 1 个文件/);

  await assert.rejects(
    copyFilesIntoWorkspace(workspace, [a], { maxWorkspaceBytes: 4, maxWorkspaceFiles: 100 }),
    /工作区超过快照限制/
  );
  await assert.rejects(fs.stat(path.join(workspace, 'a.txt')), { code: 'ENOENT' });

  await assert.rejects(
    copyFilesIntoWorkspace(workspace, [a], { maxWorkspaceBytes: 1024, maxWorkspaceFiles: 0 }),
    /工作区超过快照限制/
  );
  await fs.writeFile(path.join(workspace, 'seed2.txt'), 'x');
  await assert.rejects(
    copyFilesIntoWorkspace(workspace, [a], { maxWorkspaceBytes: 1024, maxWorkspaceFiles: 1 }),
    /工作区超过快照限制/
  );
});

test('copyFilesIntoWorkspace rejects symbolic links as import sources', async t => {
  const dir = await makeTempDir(t);
  const workspace = path.join(dir, 'workspace');
  await fs.mkdir(workspace);
  const externalFile = path.join(dir, 'external.txt');
  await fs.writeFile(externalFile, 'payload');
  let sourceLink;
  try {
    sourceLink = path.join(dir, 'link-source');
    if (process.platform === 'win32') {
      const targetDir = path.join(dir, 'link-target');
      await fs.mkdir(targetDir);
      await fs.writeFile(path.join(targetDir, 'file.txt'), 'x');
      await fs.symlink(targetDir, sourceLink, 'junction');
    } else {
      await fs.symlink(externalFile, sourceLink, 'file');
    }
  } catch (error) {
    if (['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) {
      t.skip('当前环境不允许创建符号链接：' + error.code);
      return;
    }
    throw error;
  }
  await assert.rejects(copyFilesIntoWorkspace(workspace, [sourceLink]), /暂不支持拖入符号链接/);
});

test('sanitizeImportFileName cleans Windows-invalid characters, ADS suffixes, trailing dots/spaces and reserved names', () => {
  assert.equal(sanitizeImportFileName('a<b>c|d?e*.txt'), 'a_b_c_d_e_.txt');
  assert.equal(sanitizeImportFileName('C:\\Users\\demo\\notes?.txt'), 'notes_.txt');
  assert.equal(sanitizeImportFileName('file.txt:zone'), 'file.txt');
  assert.equal(sanitizeImportFileName('archive.tar.gz:stream:$DATA'), 'archive.tar.gz');
  assert.equal(sanitizeImportFileName('report.xlsx...   '), 'report.xlsx');
  assert.equal(sanitizeImportFileName('notes.txt . . '), 'notes.txt');
  assert.equal(sanitizeImportFileName('CON.txt'), '_CON.txt');
  assert.equal(sanitizeImportFileName('nul'), '_nul');
  assert.equal(sanitizeImportFileName('COM1.csv'), '_COM1.csv');
  assert.equal(sanitizeImportFileName('console.txt'), 'console.txt');
  assert.throws(() => sanitizeImportFileName('...'), /无效的文件名/);
});

test('copyFilesIntoWorkspace rejects target paths exceeding 260 characters on simulated win32', async t => {
  const dir = await makeTempDir(t);
  const longWorkspace = await makeLongWorkspace(dir);
  const nameLength = Math.min(200, Math.max(24, 260 - longWorkspace.length + 6));
  const sourceName = `${'l'.repeat(nameLength - 4)}.txt`;
  const sourcePath = path.join(dir, sourceName);
  await fs.writeFile(sourcePath, 'payload');
  const targetPath = path.join(longWorkspace, sourceName);
  assert.ok(targetPath.length >= 260, `expected target path >= 260, got ${targetPath.length}`);

  await assert.rejects(
    copyFilesIntoWorkspace(longWorkspace, [sourcePath], { platform: 'win32' }),
    /Windows 260 字符限制/
  );
  assert.deepEqual(await fs.readdir(longWorkspace), []);
});

test('validateWorkspaceRelativePath accepts valid relative paths and rejects traversal, absolute paths, NUL bytes and missing files', async t => {
  const dir = await makeTempDir(t);
  const workspace = path.join(dir, 'workspace');
  await fs.mkdir(path.join(workspace, 'subdir'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'top.txt'), 'top');
  await fs.writeFile(path.join(workspace, 'subdir', 'nested.txt'), 'nested');
  await fs.writeFile(path.join(dir, 'outside.txt'), 'outside');

  const top = validateWorkspaceRelativePath(workspace, 'top.txt');
  assert.deepEqual(top, {
    absPath: await fs.realpath(path.join(workspace, 'top.txt')),
    relativePath: 'top.txt'
  });

  const nested = validateWorkspaceRelativePath(workspace, 'subdir/nested.txt');
  assert.deepEqual(nested, {
    absPath: await fs.realpath(path.join(workspace, 'subdir', 'nested.txt')),
    relativePath: 'subdir/nested.txt'
  });

  const backslash = validateWorkspaceRelativePath(workspace, 'subdir\\nested.txt');
  assert.equal(backslash.relativePath, 'subdir/nested.txt');
  assert.equal(backslash.absPath, nested.absPath);

  assert.throws(
    () => validateWorkspaceRelativePath(workspace, '../outside.txt'),
    /附件路径必须位于当前工作区内/
  );
  assert.throws(
    () => validateWorkspaceRelativePath(workspace, '/etc/passwd'),
    /附件路径必须位于当前工作区内/
  );
  assert.throws(
    () => validateWorkspaceRelativePath(workspace, 'C:\\Windows\\win.ini'),
    /附件路径必须位于当前工作区内/
  );
  assert.throws(
    () => validateWorkspaceRelativePath(workspace, 'bad\0name.txt'),
    /附件路径必须位于当前工作区内/
  );
  assert.throws(
    () => validateWorkspaceRelativePath(workspace, 'missing.txt'),
    /工作区内不存在文件/
  );
});

test('validateWorkspaceRelativePath rejects symlinks that escape the workspace', async t => {
  const dir = await makeTempDir(t);
  const workspace = path.join(dir, 'workspace');
  const outsideDir = path.join(dir, 'outside');
  await fs.mkdir(workspace);
  await fs.mkdir(outsideDir);
  const outsideFile = path.join(outsideDir, 'secret.txt');
  await fs.writeFile(outsideFile, 'secret');

  let relativePath;
  try {
    if (process.platform === 'win32') {
      const linkDir = path.join(workspace, 'linked-out');
      await fs.symlink(outsideDir, linkDir, 'junction');
      relativePath = 'linked-out/secret.txt';
    } else {
      const linkFile = path.join(workspace, 'link.txt');
      await fs.symlink(outsideFile, linkFile, 'file');
      relativePath = 'link.txt';
    }
  } catch (error) {
    if (['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) {
      t.skip('当前环境不允许创建符号链接：' + error.code);
      return;
    }
    throw error;
  }

  assert.throws(
    () => validateWorkspaceRelativePath(workspace, relativePath),
    /符号链接|超出当前工作区范围/
  );
});

test('resolveRevealTarget returns workspace root for empty input and resolves existing files', async t => {
  const dir = await makeTempDir(t);
  const workspace = path.join(dir, 'workspace');
  await fs.mkdir(path.join(workspace, 'subdir'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'subdir', 'nested.txt'), 'nested');
  const realWorkspace = await fs.realpath(workspace);

  assert.equal(resolveRevealTarget(workspace), realWorkspace);
  assert.equal(resolveRevealTarget(workspace, ''), realWorkspace);
  assert.equal(resolveRevealTarget(workspace, '   '), realWorkspace);
  assert.equal(resolveRevealTarget(workspace, null), realWorkspace);
  assert.equal(resolveRevealTarget(workspace, undefined), realWorkspace);
  assert.equal(
    resolveRevealTarget(workspace, 'subdir/nested.txt'),
    await fs.realpath(path.join(workspace, 'subdir', 'nested.txt'))
  );
  assert.throws(
    () => resolveRevealTarget(workspace, '../outside.txt'),
    /附件路径必须位于当前工作区内/
  );
  assert.throws(() => resolveRevealTarget(''), /请先选择工作文件夹/);
});

test('default workspace auto-initializes and runs a task without manually selecting a folder', async t => {
  const harness = await createHarness(t, { useDefaultWorkspace: true });
  const { work, events, defaultWorkspaceRoot: defaultRoot } = harness;

  assert.equal(work.state().workspace, null);
  assert.equal(work.state().workspaceMode, 'default');

  const state = work.ensureDefaultWorkspace();
  assert.equal(state.workspaceMode, 'default');
  assert.equal(state.workspaceLabel, '默认工作区');
  assert.ok(state.workspace);
  assert.match(path.basename(state.workspace), /^session-\d{8}-\d{6}(?:-\d+)?$/);
  assert.equal(path.dirname(state.workspace), await fs.realpath(defaultRoot));
  assert.equal(work.ensureDefaultWorkspace().workspace, state.workspace);

  const from = events.length;
  const { started, approval, completed } = await runNormalTurn(
    harness,
    { text: '直接开始任务' },
    from
  );
  assert.equal(started.text, '直接开始任务');
  assert.deepEqual(started.attachments, []);
  assert.equal(approval.cwd, state.workspace);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.workspace, state.workspace);
  assert.equal(completed.undoable, true);
  assert.deepEqual(completed.changed, { added: ['decision.txt', 'example.txt'], modified: [], deleted: [] });
  assert.equal(await fs.readFile(path.join(state.workspace, 'example.txt'), 'utf8'), 'after');
  assert.equal(await fs.readFile(path.join(state.workspace, 'decision.txt'), 'utf8'), 'accept');
  assert.equal(work.state().threadId, 'thread-1');
  assert.equal(work.state().running, false);
});

test('importFiles copies attachments into the default workspace and send preserves display text while undo restores it', async t => {
  const harness = await createHarness(t, { useDefaultWorkspace: true });
  const { work, dir, events } = harness;
  const state = work.ensureDefaultWorkspace();
  const workspace = state.workspace;

  const externalDir = path.join(dir, 'external');
  await fs.mkdir(externalDir);
  const source = path.join(externalDir, 'report.txt');
  await fs.writeFile(source, '销售额,100\n');

  const imported = await work.importFiles([source]);
  assert.equal(imported.files.length, 1);
  assert.equal(imported.files[0].name, 'report.txt');
  assert.equal(imported.files[0].relativePath, 'report.txt');
  assert.equal(imported.files[0].copied, true);
  assert.equal(imported.state.workspace, workspace);
  assert.equal(await fs.readFile(path.join(workspace, 'report.txt'), 'utf8'), '销售额,100\n');

  const from = events.length;
  const { turnId, started, approval, completed } = await runNormalTurn(
    harness,
    { text: '汇总一下', attachments: ['report.txt'] },
    from
  );
  assert.equal(started.text, '汇总一下');
  assert.deepEqual(started.attachments, ['report.txt']);
  assert.equal(approval.cwd, workspace);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.workspace, workspace);
  assert.equal(completed.undoable, true);
  assert.equal(await fs.readFile(path.join(workspace, 'example.txt'), 'utf8'), 'after');
  assert.equal(await fs.readFile(path.join(workspace, 'decision.txt'), 'utf8'), 'accept');

  assert.deepEqual(await work.undo(turnId), { restored: true, conflicts: [] });
  await assert.rejects(fs.stat(path.join(workspace, 'example.txt')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(workspace, 'decision.txt')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(workspace, 'report.txt'), 'utf8'), '销售额,100\n');
});

test('attachments alone can start a task and out-of-workspace attachments are blocked', async t => {
  const harness = await createHarness(t, { useDefaultWorkspace: true });
  const { work, events } = harness;
  const state = work.ensureDefaultWorkspace();
  const workspace = state.workspace;
  await fs.writeFile(path.join(workspace, 'notes.md'), 'hello');

  assert.throws(
    () => work.send({ text: '读取外部文件', attachments: ['../secret.txt'] }),
    /附件路径必须位于当前工作区内/
  );
  assert.equal(work.state().running, false);
  assert.equal(work.state().threadId, null);

  const from = events.length;
  const { started, approval, completed } = await runNormalTurn(
    harness,
    { text: '', attachments: ['notes.md'] },
    from
  );
  assert.equal(started.text, '');
  assert.deepEqual(started.attachments, ['notes.md']);
  assert.equal(approval.cwd, workspace);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.undoable, true);
});

test('setWorkspace switches to custom folder and useDefaultWorkspace switches back while resetting threadId', async t => {
  const harness = await createHarness(t, { useDefaultWorkspace: true });
  const { work, dir, events } = harness;
  const initialState = work.ensureDefaultWorkspace();
  const firstDefaultWorkspace = initialState.workspace;

  const from = events.length;
  await runNormalTurn(harness, { text: '先跑一轮' }, from);
  assert.equal(work.state().threadId, 'thread-1');

  const customDir = path.join(dir, 'custom-project');
  await fs.mkdir(customDir);
  const customState = work.setWorkspace(customDir);
  const realCustomDir = await fs.realpath(customDir);
  assert.equal(customState.workspace, realCustomDir);
  assert.equal(customState.workspaceMode, 'custom');
  assert.equal(customState.workspaceLabel, path.basename(realCustomDir));
  assert.equal(customState.workspaceLabel, 'custom-project');
  assert.equal(customState.threadId, null);

  const switched = work.useDefaultWorkspace();
  assert.equal(switched.workspaceMode, 'default');
  assert.equal(switched.workspaceLabel, '默认工作区');
  assert.equal(switched.threadId, null);
  assert.notEqual(switched.workspace, firstDefaultWorkspace);
  assert.notEqual(switched.workspace, realCustomDir);
  assert.match(path.basename(switched.workspace), /^session-\d{8}-\d{6}(?:-\d+)?$/);
  assert.equal(switched.workspace, await fs.realpath(switched.workspace));

  const reused = work.useDefaultWorkspace();
  assert.equal(reused.workspace, switched.workspace);

  await fs.writeFile(path.join(switched.workspace, 'draft.txt'), 'x');
  const rotated = work.useDefaultWorkspace();
  assert.notEqual(rotated.workspace, switched.workspace);
  assert.match(path.basename(rotated.workspace), /^session-\d{8}-\d{6}(?:-\d+)?$/);
});

test('newThread reuses empty default session dir and rotates after activity', async t => {
  const harness = await createHarness(t, { useDefaultWorkspace: true });
  const { work, events } = harness;
  const firstWorkspace = work.ensureDefaultWorkspace().workspace;

  assert.equal(work.newThread(), true);
  assert.equal(work.state().workspace, firstWorkspace);
  assert.equal(work.state().threadId, null);

  await fs.writeFile(path.join(firstWorkspace, 'draft.txt'), 'x');
  assert.equal(work.newThread(), true);
  const secondWorkspace = work.state().workspace;
  assert.notEqual(secondWorkspace, firstWorkspace);
  assert.match(path.basename(secondWorkspace), /^session-\d{8}-\d{6}(?:-\d+)?$/);
  assert.equal((await fs.stat(secondWorkspace)).isDirectory(), true);

  const from = events.length;
  await runNormalTurn(harness, { text: '第二轮对话' }, from);
  assert.equal(work.state().threadId, 'thread-1');

  for (const name of await fs.readdir(secondWorkspace)) {
    await fs.rm(path.join(secondWorkspace, name), { recursive: true, force: true });
  }
  assert.equal(isDirectoryEmpty(secondWorkspace), true);
  assert.equal(work.newThread(), true);
  const thirdWorkspace = work.state().workspace;
  assert.notEqual(thirdWorkspace, secondWorkspace);
  assert.notEqual(thirdWorkspace, firstWorkspace);
  assert.match(path.basename(thirdWorkspace), /^session-\d{8}-\d{6}(?:-\d+)?$/);
  assert.equal(work.state().threadId, null);
  assert.equal(isDirectoryEmpty(thirdWorkspace), true);
  assert.equal(await fs.readFile(path.join(firstWorkspace, 'draft.txt'), 'utf8'), 'x');
});

test('running task blocks importFiles, useDefaultWorkspace and setWorkspace', async t => {
  const harness = await createHarness(t, { useDefaultWorkspace: true });
  const { work, dir, events } = harness;
  const state = work.ensureDefaultWorkspace();
  const workspace = state.workspace;
  const externalDir = path.join(dir, 'external');
  await fs.mkdir(externalDir);
  const external = path.join(externalDir, 'while-running.txt');
  await fs.writeFile(external, 'payload');
  const customDir = path.join(dir, 'custom-dir');
  await fs.mkdir(customDir);

  const from = events.length;
  const startedPromise = harness.waitFor('turn-started', from);
  const approvalPromise = harness.waitFor('approval', from);
  const completedPromise = harness.waitFor('turn-completed', from);
  const { turnId } = await work.send({ text: '运行中任务' });
  await startedPromise;
  const approval = await approvalPromise;
  assert.equal(approval.turnId, turnId);
  assert.equal(work.state().running, true);

  await assert.rejects(work.importFiles([external]), /请等待当前任务结束/);
  assert.throws(() => work.useDefaultWorkspace(), /请等待当前任务结束/);
  assert.throws(() => work.setWorkspace(customDir), /请等待当前任务结束/);
  assert.equal(work.state().workspace, workspace);
  assert.equal(work.state().workspaceMode, 'default');

  assert.equal(work.approve({ requestId: approval.requestId, decision: 'accept' }), true);
  const completed = await completedPromise;
  assert.equal(completed.status, 'completed');
  assert.equal(work.state().running, false);

  const importedAfter = await work.importFiles([external]);
  assert.equal(importedAfter.files[0].copied, true);
  assert.equal(importedAfter.files[0].relativePath, 'while-running.txt');
});

test('imports in a Git workspace skip only the whole-folder snapshot cap, retaining per-file limits', async t => {
  const dir = await makeTempDir(t);
  const workspace = path.join(dir, 'workspace'), file = path.join(dir, 'attachment.txt');
  await fs.mkdir(workspace);
  await fs.writeFile(file, 'new file');
  await fs.writeFile(path.join(workspace, 'prior'), 'prior');
  const options = { gitWorkspace: true, maxWorkspaceBytes: 1 };
  await assert.rejects(copyFilesIntoWorkspace(workspace, [file], { ...options, maxFileBytes: 2 }), /文件过大/);
  const result = await copyFilesIntoWorkspace(workspace, [file], options);
  assert.equal(result[0].relativePath, 'attachment.txt');
});
