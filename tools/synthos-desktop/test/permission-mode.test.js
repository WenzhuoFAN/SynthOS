'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createSettings } = require('../src/main/settings');
const { createWork, PERMISSION_POLICIES, sandboxPolicyOf } = require('../src/main/work');

function tempSettingsFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-permission-mode-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'settings.json');
}

test('settings permission mode defaults to risk-only auto, persists and rejects unknown values', t => {
  const file = tempSettingsFile(t);
  const settings = createSettings({ file });
  assert.equal(settings.permissionMode(), 'auto');
  assert.equal(settings.setPermissionMode('full'), 'full');
  assert.equal(settings.permissionMode(), 'full');
  assert.equal(createSettings({ file }).permissionMode(), 'full');
  assert.throws(() => settings.setPermissionMode('bogus'), /无效的权限模式/);
  assert.equal(createSettings({ file }).permissionMode(), 'full');
});

test('settings preserves theme and permission mode when either is written', t => {
  const file = tempSettingsFile(t);
  const settings = createSettings({ file });
  assert.equal(settings.setTheme('dark'), 'dark');
  settings.setPermissionMode('full');
  assert.equal(createSettings({ file }).theme(), 'dark');
  assert.equal(createSettings({ file }).permissionMode(), 'full');
  settings.setTheme('light');
  const reloaded = createSettings({ file });
  assert.equal(reloaded.theme(), 'light');
  assert.equal(reloaded.permissionMode(), 'full');
});

test('work permission and sandbox policies map each mode correctly', () => {
  assert.deepEqual(PERMISSION_POLICIES.ask, { approvalPolicy: 'untrusted', sandbox: 'workspace-write' });
  assert.deepEqual(PERMISSION_POLICIES.auto, { approvalPolicy: 'untrusted', sandbox: 'workspace-write' });
  assert.deepEqual(PERMISSION_POLICIES.full, { approvalPolicy: 'never', sandbox: 'danger-full-access' });
  assert.deepEqual(sandboxPolicyOf('full'), { type: 'dangerFullAccess' });
  for (const mode of ['ask', 'auto']) {
    const policy = sandboxPolicyOf(mode);
    assert.equal(policy.type, 'workspaceWrite');
    assert.equal(policy.networkAccess, false);
  }
});

test('work normalizes unknown initial mode, updates permission mode, and rejects invalid modes', async t => {
  const dir = await fsp.mkdtemp(path.join(__dirname, '.permission-mode-'));
  const changes = [];
  const work = createWork({
    codexPath: process.execPath,
    codexArgs: [path.join(__dirname, 'fixtures/fake-app-server')],
    codexHome: path.join(dir, 'codex'),
    snapshotRoot: path.join(dir, 'snapshots'),
    proxy: { start: async () => ({ port: 12345, localKey: 'fake' }) },
    permissionMode: 'bogus',
    onPermissionModeChange: mode => changes.push(mode)
  });
  t.after(async () => {
    await work.stop();
    await fsp.rm(dir, { recursive: true, force: true });
  });
  assert.equal(work.state().permissionMode, 'ask');
  assert.deepEqual(changes, []);
  const state = work.setPermissionMode('auto');
  assert.equal(state.permissionMode, 'auto');
  assert.equal(work.state().permissionMode, 'auto');
  assert.deepEqual(changes, ['auto']);
  assert.throws(() => work.setPermissionMode('bogus'), /无效的权限模式/);
  assert.equal(work.state().permissionMode, 'auto');
  assert.deepEqual(changes, ['auto']);
});

// Test-only fake Codex app-server: it records every JSON-RPC message it receives to a log file and
// scripts approval requests based on the prompt text.
const FAKE_SERVER_SOURCE = String.raw`#!/usr/bin/env node
'use strict';
const readline = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');

const logFile = __LOG_FILE__;
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const notify = (method, params) => send({ method, params });
const record = message => fs.appendFileSync(logFile, JSON.stringify(message) + '\n');

const threadId = 'thread-1';
let workspace = '';
let initialized = false;
let turnCount = 0;
let pending = null;

function finish(turnId, status, error) {
  notify('turn/completed', { threadId, turn: { id: turnId, status, error } });
}

readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  record(msg);
  const reply = result => send({ id: msg.id, result });
  switch (msg.method) {
    case 'initialize':
      reply({ userAgent: 'fake-app-server' });
      break;
    case 'initialized':
      initialized = true;
      break;
    case 'thread/start':
      if (!initialized) throw new Error('Missing initialized notification');
      workspace = msg.params.cwd;
      reply({ thread: { id: threadId } });
      break;
    case 'turn/start': {
      const turnId = 'turn-' + (++turnCount);
      const text = msg.params.input[0].text;
      reply({ turn: { id: turnId, status: 'inProgress' } });
      notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress' } });
      if (text === 'safe' || text === 'danger' || text === 'network') {
        const command = text === 'danger' ? 'Remove-Item -Recurse -Force C:\\Windows' : 'Get-ChildItem';
        const requestId = 'approval-' + turnId;
        pending = { requestId, turnId };
        notify('item/started', { threadId, turnId, item: { id: 'command-1', type: 'commandExecution',
          command, cwd: workspace, status: 'inProgress' } });
        const params = { threadId, turnId, itemId: 'command-1', command, cwd: workspace };
        if (text === 'network') params.networkApprovalContext = { host: 'example.com', protocol: 'https' };
        send({ id: requestId, method: 'item/commandExecution/requestApproval', params });
      } else {
        setTimeout(() => finish(turnId, 'completed'), 10);
      }
      break;
    }
    case 'turn/interrupt':
      reply({});
      finish(msg.params.turnId, 'interrupted');
      break;
    default:
      if (pending && msg.id === pending.requestId) {
        const current = pending;
        pending = null;
        notify('serverRequest/resolved', { threadId, requestId: current.requestId });
        fs.writeFileSync(path.join(workspace, 'decision.txt'), String(msg.result && msg.result.decision));
        notify('item/agentMessage/delta', { threadId, turnId: current.turnId, itemId: 'agent-1', delta: '完成' });
        notify('item/completed', { threadId, turnId: current.turnId, item: { id: 'agent-1', type: 'agentMessage', text: '完成' } });
        notify('thread/tokenUsage/updated', { threadId, turnId: current.turnId,
          tokenUsage: { total: { inputTokens: 5, outputTokens: 2 }, last: { inputTokens: 5, outputTokens: 2 } } });
        finish(current.turnId, 'completed');
      }
  }
});
`;

async function readLog(file) {
  let text;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return text.split('\n').filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

async function waitForLog(file, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const match = (await readLog(file)).find(predicate);
    if (match) return match;
    if (Date.now() >= deadline) throw new Error('Timed out waiting for fake app-server log entry');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function setup(t, options = {}) {
  const dir = await fsp.mkdtemp(path.join(__dirname, '.permission-mode-'));
  const workspace = path.join(dir, 'workspace');
  await fsp.mkdir(workspace);
  await fsp.writeFile(path.join(workspace, 'example.txt'), 'before');
  const logFile = path.join(dir, 'server-log.jsonl');
  const serverFile = path.join(dir, 'fake-app-server.js');
  await fsp.writeFile(serverFile, FAKE_SERVER_SOURCE.replace('__LOG_FILE__', () => JSON.stringify(logFile)));
  const events = [];
  let listener;
  const work = createWork({
    codexPath: process.execPath,
    codexArgs: [serverFile],
    expandPrompt: options.expandPrompt, getPreferences: options.getPreferences,
    codexHome: path.join(dir, 'codex'),
    snapshotRoot: path.join(dir, 'snapshots'),
    proxy: { start: async () => ({ port: 12345, localKey: 'fake' }) },
    ...(options.permissionMode === undefined ? {} : { permissionMode: options.permissionMode }),
    ...(options.onPermissionModeChange === undefined ? {} : { onPermissionModeChange: options.onPermissionModeChange }),
    onEvent: event => { events.push(event); listener?.(event); }
  });
  t.after(async () => {
    try { await work.stop(); } finally { await fsp.rm(dir, { recursive: true, force: true }); }
  });
  work.setWorkspace(workspace);
  const waitFor = type => new Promise(resolve => {
    const existing = events.find(event => event.type === type);
    if (existing) return resolve(existing);
    listener = event => { if (event.type === type) { listener = null; resolve(event); } };
  });
  return { work, workspace, events, logFile, waitFor };
}

test('work sends full-access policy on thread/start and turn/start in full mode', { timeout: 15000 }, async t => {
  const { work, logFile, waitFor } = await setup(t, { permissionMode: 'full' });
  await work.send({ text: 'complete' });
  await waitFor('turn-completed');
  const records = await readLog(logFile);
  const threadStart = records.find(record => record.method === 'thread/start');
  const turnStart = records.find(record => record.method === 'turn/start');
  assert.ok(threadStart, 'thread/start request was sent');
  assert.ok(turnStart, 'turn/start request was sent');
  assert.equal(threadStart.params.approvalPolicy, 'never');
  assert.equal(threadStart.params.sandbox, 'danger-full-access');
  assert.equal(turnStart.params.approvalPolicy, 'never');
  assert.deepEqual(turnStart.params.sandboxPolicy, { type: 'dangerFullAccess' });
});

test('work sends workspace-write untrusted policy on thread/start and turn/start in auto mode', { timeout: 15000 }, async t => {
  const { work, logFile, waitFor } = await setup(t, { permissionMode: 'auto' });
  await work.send({ text: 'complete' });
  await waitFor('turn-completed');
  const records = await readLog(logFile);
  const threadStart = records.find(record => record.method === 'thread/start');
  const turnStart = records.find(record => record.method === 'turn/start');
  assert.ok(threadStart, 'thread/start request was sent');
  assert.ok(turnStart, 'turn/start request was sent');
  assert.equal(threadStart.params.approvalPolicy, 'untrusted');
  assert.equal(threadStart.params.sandbox, 'workspace-write');
  assert.equal(turnStart.params.approvalPolicy, 'untrusted');
  assert.equal(turnStart.params.sandboxPolicy.type, 'workspaceWrite');
  assert.equal(turnStart.params.sandboxPolicy.networkAccess, false);
});

test('auto mode auto-accepts a non-dangerous command approval without an approval event', { timeout: 15000 }, async t => {
  const { work, events, logFile, waitFor } = await setup(t, { permissionMode: 'auto' });
  await work.send({ text: 'safe' });
  await waitFor('turn-completed');
  // The fake server only logs messages it receives; its approval request for turn-1 has id 'approval-turn-1'.
  const response = await waitForLog(logFile, record => record.id === 'approval-turn-1' && record.result);
  assert.deepEqual(response && response.result, { decision: 'accept' });
  assert.equal(events.some(event => event.type === 'approval'), false);
});

test('auto mode still asks for a dangerous command approval and does not auto-answer', { timeout: 15000 }, async t => {
  const { work, logFile, waitFor } = await setup(t, { permissionMode: 'auto' });
  await work.send({ text: 'danger' });
  const approval = await waitFor('approval');
  assert.equal(approval.danger, true);
  assert.equal(approval.command, 'Remove-Item -Recurse -Force C:\\Windows');
  await delay(100);
  assert.equal((await readLog(logFile)).some(record => record.id === approval.requestId && record.result), false);
  assert.equal(work.approve({ requestId: approval.requestId, decision: 'decline' }), true);
  const completed = await waitFor('turn-completed');
  assert.equal(completed.status, 'completed');
  const response = await waitForLog(logFile, record => record.id === approval.requestId && record.result);
  assert.deepEqual(response.result, { decision: 'decline' });
});

test('auto mode asks when networkApprovalContext marks a command dangerous', { timeout: 15000 }, async t => {
  const { work, logFile, waitFor } = await setup(t, { permissionMode: 'auto' });
  await work.send({ text: 'network' });
  const approval = await waitFor('approval');
  assert.equal(approval.danger, true);
  await delay(100);
  assert.equal((await readLog(logFile)).some(record => record.id === approval.requestId && record.result), false);
  assert.equal(work.approve({ requestId: approval.requestId, decision: 'accept' }), true);
  const completed = await waitFor('turn-completed');
  assert.equal(completed.status, 'completed');
  const response = await waitForLog(logFile, record => record.id === approval.requestId && record.result);
  assert.deepEqual(response.result, { decision: 'accept' });
});

test('ask mode emits an approval event for a non-dangerous command', { timeout: 15000 }, async t => {
  const { work, logFile, waitFor } = await setup(t, { permissionMode: 'ask' });
  await work.send({ text: 'safe' });
  const approval = await waitFor('approval');
  assert.equal(approval.kind, 'command');
  assert.equal(approval.danger, false);
  assert.equal(approval.command, 'Get-ChildItem');
  await delay(100);
  assert.equal((await readLog(logFile)).some(record => record.id === approval.requestId && record.result), false);
  assert.equal(work.approve({ requestId: approval.requestId, decision: 'accept' }), true);
  const completed = await waitFor('turn-completed');
  assert.equal(completed.status, 'completed');
  const response = await waitForLog(logFile, record => record.id === approval.requestId && record.result);
  assert.deepEqual(response.result, { decision: 'accept' });
});

test('reasoning effort is applied on the actual turn, including Ultra, and editing mode requests approval', async t => {
  const { work, logFile, waitFor } = await setup(t, { permissionMode: 'ask' });
  work.setEffort('xhigh');
  await work.send({ text: 'complete' });
  await waitFor('turn-completed');
  const turn = (await readLog(logFile)).find(r => r.method === 'turn/start');
  assert.equal(turn.params.effort, 'xhigh');
  assert.equal(turn.params.approvalPolicy, 'untrusted');
});

test('expanded skill instructions reach Codex without replacing the user-visible slash command', async t => {
  const { work, logFile, waitFor } = await setup(t, { expandPrompt: async (_, text) => 'Skill instructions\n' + text });
  await work.send({ text: '/report weekly' });
  await waitFor('turn-completed');
  const turn = (await readLog(logFile)).find(r => r.method === 'turn/start');
  assert.equal(turn.params.input[0].text, 'Skill instructions\n/report weekly');
  assert.equal((await waitFor('turn-started')).text, '/report weekly');
});

test('custom risk rules override low-risk auto mode, built-in risk cannot be allowlisted', async t => {
  const getPreferences = () => ({ riskCommands: ['Get-ChildItem'], allowCommands: ['Get-ChildItem', 'Remove-Item -Recurse -Force C:\\Windows'] });
  for (const text of ['safe', 'danger']) {
    const { work, events, waitFor } = await setup(t, { permissionMode: 'auto', getPreferences });
    await work.send({ text });
    await delay(80);
    const approval = events.find(e => e.type === 'approval');
    assert.equal(approval?.danger, true);
    work.approve({ requestId: approval.requestId, decision: 'decline' });
    await waitFor('turn-completed');
  }
});

test('exact read-only allowlist can approve a safe request but not network escalation', async t => {
  const getPreferences = () => ({ allowCommands: ['Get-ChildItem'] });
  const { work, events, waitFor } = await setup(t, { permissionMode: 'ask', getPreferences });
  await work.send({ text: 'safe' });
  await delay(80);
  assert.equal(events.some(e => e.type === 'approval'), false);
  await waitFor('turn-completed');
  await work.send({ text: 'network' });
  const approval = await waitFor('approval');
  assert.equal(approval.danger, true);
  work.approve({ requestId: approval.requestId, decision: 'decline' });
});
