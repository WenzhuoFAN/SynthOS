'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const os = require('node:os');
const fs = require('node:fs');
const { createTerminal, shellPlan } = require('../src/main/terminal');

test('PowerShell receives the typed command as a single argument without cwd interpolation', () => {
  const plan = shellPlan('Get-Location', 'win32');
  assert.match(plan.command, /powershell\.exe$/i);
  assert.ok(plan.args.includes('-NoProfile'));
  assert.equal(plan.args.at(-1), 'Get-Location');
  assert.equal(shellPlan('pwd', 'darwin').command, '/bin/zsh');
});

// Keep cancellation on its own clock. On a cold Windows runner, a single
// successful PowerShell invocation can take longer than the entire stop budget.
const shellTimeout = process.platform === 'win32' ? 90000 : 15000;
async function measure(t, label, pending, budget = shellTimeout) {
  const started = performance.now();
  let timer;
  try {
    return await Promise.race([pending, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' exceeded ' + budget + ' ms')), budget);
    })]);
  } finally {
    clearTimeout(timer);
    t.diagnostic(label + ' took ' + Math.round(performance.now() - started) + ' ms');
  }
}

test('terminal streams only to the requested thread and releases after exit and cancel', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synthos terminal-')));
  const logs = [];
  const terminal = createTerminal({ onEvent: e => logs.push(e) });
  t.after(async () => {
    await terminal.stop();
    fs.rmSync(root, { force: true, recursive: true, maxRetries: 4, retryDelay: 200 });
  });
  const windows = process.platform === 'win32';
  // PowerShell may expand an 8.3 temp path (e.g. RUNNER~1). Check the
  // actual directory identity, then prove relative reads and writes land there.
  const marker = randomUUID();
  fs.writeFileSync(path.join(root, 'cwd-in.txt'), marker);
  const command = windows
    ? '(Get-Location).Path; Copy-Item -LiteralPath cwd-in.txt -Destination cwd-out.txt; Get-Content -LiteralPath cwd-out.txt -Raw'
    : 'pwd && cp cwd-in.txt cwd-out.txt && cat cwd-out.txt';
  const result = await measure(t, 'working directory', terminal.run('A', root, command));
  const stdout = logs.filter(e => e.localId === 'A' && !e.error).map(e => e.delta || '').join('').trim();
  const [reported, content] = stdout.split(/\r?\n/);
  const detail = JSON.stringify({ root, stdout, stderr: logs.filter(e => e.error).map(e => e.delta).join('').slice(0, 500) });
  assert.equal(result.exitCode, 0, detail);
  assert.ok(path.isAbsolute(reported), detail);
  const directoryId = folder => {
    const { dev, ino } = fs.statSync(folder, { bigint: true });
    return [dev, ino];
  };
  assert.deepEqual(directoryId(reported), directoryId(root), detail);
  t.diagnostic('Same working directory, identical path spelling: ' + (reported === root));
  assert.equal(content, marker, detail);
  assert.equal(fs.readFileSync(path.join(root, 'cwd-out.txt'), 'utf8'), marker);
  assert.equal(logs.some(e => e.localId !== 'A'), false);
  assert.equal(terminal.running('A'), false);
  const slow = terminal.run('A', root, windows ? 'Start-Sleep 30' : 'sleep 30');
  assert.equal(terminal.running('A'), true);
  await assert.rejects(terminal.run('A', root, 'pwd'), /运行/);
  const [, stopped] = await measure(t, 'cancel and release', Promise.all([terminal.stop('A'), slow]), 15000);
  assert.equal(stopped.stopped, true);
  assert.equal(terminal.running('A'), false);
  await assert.rejects(terminal.run('A', root, 'rm -rf unwanted.txt'), /确认/);
  assert.equal((await measure(t, 'reuse thread', terminal.run('A', root, 'echo done'))).exitCode, 0);
});

test('user-specified high-risk rules apply to the manual terminal even for normally harmless commands', async t => {
  const command = 'echo local-check';
  const terminal = createTerminal({ onEvent: () => {}, getPreferences: () => ({ riskCommands: ['local-check'] }) });
  t.after(() => terminal.stop());
  await assert.rejects(terminal.run('a', __dirname, command), { code: 'CONFIRM_COMMAND' });
  assert.equal((await measure(t, 'confirmed command', terminal.run('a', __dirname, command, true))).exitCode, 0);
});
