'use strict';

// Cross-platform, synthetic-only fixture. A second and third Electron launch
// exercise the same on-disk profile with no existing renderer or main process.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { saveJson } = require('../src/main/storage');

function seed(root) {
  const project = path.join(root, 'Shared project');
  fs.mkdirSync(project);
  saveJson(path.join(root, 'projects.json'), [{ path: project, name: 'Shared project' }]);
  const id = randomUUID(), turnId = randomUUID(), timestamp = new Date().toISOString();
  const session = path.join(root, 'codex/sessions/2026/12/01');
  fs.mkdirSync(session, { recursive: true });
  const row = (type, payload) => JSON.stringify({ timestamp, type, payload });
  const event = (type, extra) => row('event_msg', { type, turn_id: turnId, ...extra });
  fs.writeFileSync(path.join(session, 'rollout-2026-12-01T09-08-07-' + id + '.jsonl'), [
    row('session_meta', { id, session_id: id, timestamp, cwd: project, account_scoped: true,
      originator: 'synthos_desktop', model_provider: 'synthos' }),
    event('task_started'), event('user_message', { message: '只回复 OK' }),
    event('agent_message', { message: 'OK' }), event('task_complete', { last_agent_message: 'OK' })
  ].join('\n') + '\n');
  const key = createHash('sha256').update('studio@example.com').digest('hex').slice(0, 24);
  const account = path.join(root, 'threads', key);
  const activeId = randomUUID();
  saveJson(path.join(account, 'threads.json'), { activeId, threads: [{ id: activeId, project, workspace: project,
    threadId: randomUUID(), title: '只回复 OK', updatedAt: Date.now(), model: 'gpt-6.2-sol', effort: 'medium' }] });
  saveJson(path.join(account, activeId, 'events.json'), [
    { type: 'turn-started', turnId, text: '只回复 OK' },
    { type: 'agent-message', turnId, itemId: 'one', text: 'OK' },
    { type: 'turn-completed', turnId, status: 'completed' }
  ]);
}

async function run({ stage, js, wait, click, shot, layout }) {
  const count = () => js('document.querySelectorAll(".thread-row").length');
  const active = () => js('document.querySelector(".thread-row.active").dataset.id');
  const checkChat = async () => {
    await wait('document.querySelector(".turn-summary")');
    assert.equal(await js('document.querySelectorAll(".user-bubble").length'), 1);
    assert.equal(await js('document.querySelector(".user-bubble").textContent'), '只回复 OK');
    assert.equal(await js('document.querySelectorAll(".agent-text").length'), 1);
    assert.equal(await js('document.querySelector(".agent-text").textContent.trim()'), 'OK');
    assert.equal(await js('document.querySelector("#prompt").disabled'), false);
    await layout();
  };
  await checkChat();
  if (stage === 'import') {
    assert.equal(await count(), 1);
    const original = await active();
    await wait('document.querySelector("#legacy-open:not([hidden])")');
    await click('#legacy-open');
    await wait('document.querySelector("#legacy-dialog[open]")');
    assert.ok(await js('document.querySelector("#legacy-confirm").disabled'));
    assert.ok(!await js('document.querySelector("#legacy-dialog").textContent.includes("只回复 OK")'));
    await click('#legacy-later');
    assert.equal(await count(), 1);
    await click('#account-trigger');
    await click('#menu-settings');
    await click('[data-settings-tab="account"]');
    await click('#legacy-scan');
    await wait('document.querySelector("#legacy-dialog[open] .legacy-group input")');
    await click('#legacy-later');
    await click('#settings-close');
    await click('#legacy-open');
    await click('.legacy-group input');
    assert.ok(await js('document.querySelector(".legacy-entry input").checked'));
    await shot('history-01-confirm');
    await click('#legacy-confirm');
    await wait('!document.querySelector("#legacy-dialog").open && document.querySelector(".thread-row.legacy")');
    assert.equal(await active(), original);
    assert.equal(await count(), 2);
    await checkChat();
    await shot('history-02-original');
    await click('.thread-row.legacy .thread-select');
    await wait('document.querySelector(".thread-row.active.legacy") && !document.querySelector("#prompt").disabled');
    assert.notEqual(await active(), original);
    await checkChat();
    await shot('history-03-imported');
  } else {
    await wait('document.querySelector("#legacy-scan").dataset.ready === "true"');
    assert.equal(await js('document.querySelector("#legacy-open").hidden'), true);
    if (stage === 'restart') {
      assert.equal(await count(), 2);
      assert.ok(await js('!!document.querySelector(".thread-row.active.legacy")'));
      await shot('history-04-restart');
      await click('.thread-row.active .thread-more');
      await click('#float-menu [data-action=delete]');
      await click('#dialog-ok');
      await wait('!document.querySelector(".thread-row.legacy") && !document.querySelector("#prompt").disabled');
      await checkChat();
    }
    assert.equal(await count(), 1);
    if (stage === 'deleted') await shot('history-05-deleted');
  }
  console.log('History migration ' + stage + ' OK on ' + process.platform);
}
module.exports = { seed, run };
