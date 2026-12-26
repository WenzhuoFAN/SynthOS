'use strict';

// New and previously signed-in users sync without another browser prompt. No requests leave the test process.
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const items = ['整理访谈记录', '城市绿地与夏季降温', '周末的骑行路线', '网页端的旧对话'].map((title, i) =>
  ({ id: randomUUID(), title, pinned: !i, updatedAt: Date.now() - (i + 1) * 86400000 }));
let fail = false, uploads = 0;
const local = randomUUID();
function seed(root, workspace) {
  const user = createHash('sha256').update('studio@example.com').digest('hex').slice(0, 24);
  const profile = path.join(root, 'threads', user);
  fs.mkdirSync(path.join(profile, local), { recursive: true });
  fs.writeFileSync(path.join(profile, 'threads.json'), JSON.stringify({ activeId: local,
    threads: [{ id: local, title: '本机写作计划', project: null, workspace, updatedAt: Date.now(), model: 'gpt-6.2-sol' }] }));
  fs.writeFileSync(path.join(profile, local, 'events.json'), JSON.stringify([
    { type: 'turn-started', turnId: 'first', time: Date.now(), text: '拟订写作计划' },
    { type: 'agent-message', turnId: 'first', itemId: 'one', time: Date.now(), text: '先确定摘要。' },
    { type: 'turn-completed', turnId: 'first', time: Date.now(), status: 'completed' }
  ]));
}
function upload(options) {
  assert.equal(options.headers.Authorization, 'Bearer fixture');
  const body = JSON.parse(options.body);
  assert.equal(body.threadId, local);
  assert.equal(body.title, '本机写作计划');
  assert.deepEqual(body.messages.map(m => m.text), ['拟订写作计划', '先确定摘要。']);
  assert.doesNotMatch(options.body, /workspace|project|attachments|草稿/);
  uploads++;
  return Response.json({ id: 'desktop-origin', changed: true });
}
const details = [];
function respond(options) {
  assert.equal(options.headers.Authorization, 'Bearer fixture');
  const { id, archived, offset, query, before } = JSON.parse(options.body);
  if (fail) return Response.json({}, { status: 503 });
  if (id) {
    details.push(id);
    const chat = items.find(row => row.id === id);
    return Response.json({ ...chat, messages: before ? [{ role: 'user', text: '更早的消息' }] : [
      { role: 'user', text: '帮我把周一的访谈整理成三条要点。', attachments: true },
      { role: 'assistant', text: '**周一访谈小结**\n\n- 通勤时间是影响出行选择的首要因素。\n- 大多数受访者希望减少换乘次数。\n- 受访者更愿意在早高峰使用公共交通。' },
      { role: 'user', text: '下一步该补充什么？' },
      { role: 'assistant', text: '建议记录每位受访者的单程耗时和换乘次数，分别比较工作日和周末。' }
    ], before: before ? null : 1 });
  }
  const active = items.slice(0, 3);
  if (uploads) active.splice(1, 0, { id: 'desktop-origin', title: '本机写作计划', updatedAt: Date.now() });
  const filtered = (archived ? items.slice(3) : active).filter(item => item.title.includes(query));
  return Response.json({ items: filtered.slice(offset, offset + 2), next: filtered.length > offset + 2 ? offset + 2 : null });
}

async function run({ js, wait, click, type, layout, shot, browserRequests, win }) {
  const localId = await js('synthos.getWorkState().then(s=>s.localId)');
  await type('#prompt', '未发送的本机草稿');
  assert.equal(await js('!!document.querySelector("#web-authorize, #web-cancel")'), false);
  await wait('document.querySelector("#web-recent").textContent.includes("本机写作计划")');
  assert.equal(uploads, 1);
  await wait('document.querySelector("#web-recent").textContent.includes("整理访谈记录")');
  assert.deepEqual(details, [], 'only titles should load until a conversation is selected');
  await shot('web-history-recent');
  items[0].title = '整理访谈记录（网页已更新）';
  await js('window.dispatchEvent(new Event("focus"))');
  await wait('document.querySelector("#web-recent").textContent.includes("网页已更新")');
  assert.equal(uploads, 1);
  await click('#web-recent button');
  await wait('document.querySelector("#web-messages").innerText.includes("周一访谈小结")');
  assert.equal(await js('document.querySelector("#web-messages .user-bubble").textContent.includes("周一的访谈")'), true);
  assert.equal(await js('document.querySelector("#web-messages .agent-text strong").textContent'), '周一访谈小结');
  await layout();
  await shot('web-history-detail');
  await click('#web-earlier');
  await wait('document.querySelector("#web-messages").innerText.includes("更早的消息")');
  assert.equal(await js('document.querySelectorAll("#web-messages .user-bubble").length'), 3);
  await click('#web-continue');
  await wait('!document.querySelector("#web-continue").disabled');
  assert.deepEqual(browserRequests, ['https://synthos.example.invalid/c/' + items[0].id]);
  await click('#web-back');
  await wait('document.querySelector("#web-list").innerText.includes("本机写作计划")');
  await click('#web-more');
  await wait('document.querySelector("#web-list").innerText.includes("骑行路线")');
  assert.ok(await js('document.querySelector("#web-list").innerText.includes("城市绿地")'));
  await shot('web-history-list');
  await type('#web-search', '骑行');
  await wait('document.querySelectorAll("#web-list button").length === 1 && document.querySelector("#web-list").innerText.includes("骑行")');
  await type('#web-search', '');
  await click('#web-archived');
  await wait('document.querySelector("#web-list").innerText.includes("旧对话")');
  win.setSize(834, 612);
  await layout();
  await shot('web-history-narrow');
  fail = true;
  await click('#library-refresh');
  await wait('!document.querySelector("#web-retry").hidden');
  fail = false;
  await click('#web-retry');
  await wait('document.querySelector("#web-list").innerText.includes("旧对话") && document.querySelector("#web-retry").hidden');
  await click('#library-close');
  assert.equal(await js('document.querySelector("#prompt").value'), '未发送的本机草稿');
  assert.equal(await js('synthos.getWorkState().then(s=>s.localId)'), localId);
  assert.equal(await js('synthos.getProjects().then(p=>p.threads.length)'), 1);
  await click('#account-trigger');
  await click('#menu-logout');
  await wait('!document.querySelector("#login-screen").hidden');
  assert.ok(!await js('document.body.textContent.includes("周一访谈小结") || document.body.textContent.includes("整理访谈记录")'));
  await click('#login-button');
  await wait('document.querySelector("#web-recent").innerText.includes("整理访谈记录")');
  assert.equal(await js('document.querySelector("#web-page").hidden'), true);
  assert.equal(uploads, 1, 'login must not re-upload acknowledged turns');
  console.log('Web history: automatic sync, local upload, detail, older messages, search, archive, refresh, browser, drafts and logout OK');
}
module.exports = { run, respond, seed, upload };
