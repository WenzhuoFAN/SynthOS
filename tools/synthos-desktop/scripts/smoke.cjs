'use strict';

// Development-only driver. npm start uses the normal preload, renderer and
// main process with an isolated profile, disposable repositories and no network.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { app, dialog, Tray, safeStorage } = require('electron');
const { createKeychain } = require('../src/main/keychain');
const researchSmoke = require('./research-smoke.cjs');

// A native modal for an uncaught test error would leave a hosted runner waiting.
// This module is only loaded for the disposable development profile.
let phase = 'loading UI fixtures';
function abortSmoke(error) {
  console.error('UI test failed during ' + phase, error);
  app.exit(1);
}
process.once('uncaughtException', abortSmoke);
process.once('unhandledRejection', abortSmoke);
const watchdog = setTimeout(() => abortSmoke(new Error('UI test timed out')), 180000);
watchdog.unref();
const cache = path.resolve(__dirname, '../.cache');
const root = path.resolve(process.env.SYNTHOS_UI_SMOKE_DIR || '.');
const webSmoke = process.env.SYNTHOS_SMOKE_WEB === '1' ? require('./web-history-smoke.cjs') : null;
const historyStage = process.env.SYNTHOS_SMOKE_HISTORY;
if (path.dirname(root) !== cache || !path.basename(root).startsWith('profile-')) throw new Error('Use a new .cache/profile-* directory');
const repo = path.join(root, 'Atlas');
const file = 'format.ts';
const original = 'export function formatPrice(amount: number) {\n  return "$" + amount.toFixed(2)\n}\n';
const shots = path.join(cache, 'screenshots');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
const fixture = Buffer.from('local updater smoke fixture');
const ext = process.platform === 'win32' ? 'win-x64.exe' : 'mac-arm64.dmg';
const updateVersion = require('../package.json').version.replace(/\d+$/, patch => String(Number(patch) + 1));
const filename = 'SynthOS-' + updateVersion + '-' + ext;
let opened = false, statusChecks = 0, challenge, annual = false, catalogueChecks = 0;
const externalFile = path.join(root, '订单 资料.txt');
const browserRequests = [];
async function openBrowser(href) {
  browserRequests.push(href);
  if (href === 'https://unavailable.invalid/') throw new Error('synthetic unavailable handler');
}
async function authorize(url) {
  const request = new URL(url);
  assert.equal(request.pathname, '/desktop-auth');
  assert.equal(request.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(request.searchParams.has('history'), false);
  challenge = request.searchParams.get('code_challenge');
  const callback = new URL(request.searchParams.get('redirect_uri'));
  assert.equal(callback.origin, 'http://127.0.0.1:' + callback.port);
  assert.equal(callback.pathname, '/callback');
  callback.search = new URLSearchParams({ state: request.searchParams.get('state'), code: 'smoke' });
  await fetch(callback, { redirect: 'error' });
}

async function testWindowsStorage() {
  // Exercise the real Windows adapter with a synthetic value in this test profile only.
  const credFilePath = path.join(root, 'test-store', 'credentials.bin');
  const open = () => createKeychain({ credFilePath });
  const sample = 'disposable-win-profile-fixture';
  assert.ok(safeStorage.isEncryptionAvailable());
  await open().set('qa', sample);
  assert.equal(fs.readFileSync(credFilePath).includes(Buffer.from(sample)), false);
  assert.equal(await open().get('qa'), sample);
  await open().remove('qa');
  assert.equal(fs.existsSync(credFilePath), false);
  console.log('Windows native safeStorage write, reopen and removal OK');
}

async function configure(keychain) {
  phase = 'configuring isolated profile';
  console.log('Configuring isolated Electron UI on', process.platform);
  if (process.platform === 'win32') await testWindowsStorage();
  fs.mkdirSync(shots, { recursive: true });
  if (historyStage) {
    if (historyStage === 'import' && !fs.existsSync(path.join(root, 'projects.json'))) require('./history-smoke.cjs').seed(root);
    await keychain.set('desktop-session', JSON.stringify({ refreshToken: 'test-fixture', email: 'studio@example.com' }));
    return;
  }
  fs.mkdirSync(path.join(root, 'home'));
  fs.mkdirSync(repo);
  if (webSmoke) webSmoke.seed(root, repo);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'SynthOS Smoke');
  git('config', 'user.email', 'smoke@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, file), original);
  git('add', '.');
  git('commit', '-qm', 'Initial price formatter');
  fs.writeFileSync(path.join(repo, file), original.replace('amount: number', 'amount: number, currency = "USD"')
    .replace('  return "$" + amount.toFixed(2)', '  return new Intl.NumberFormat("en-US", {\n    style: "currency",\n    currency,\n  }).format(amount)'));
  fs.writeFileSync(path.join(repo, 'format.test.ts'), 'expect(formatPrice(5)).toBe("$5.00")\n');
  fs.writeFileSync(externalFile, 'fixture');
  dialog.showOpenDialog = async (_window, options) => ({ canceled: false,
    filePaths: [options.properties.includes('openFile') ? externalFile : repo] });
  await keychain.set('desktop-session', JSON.stringify({ refreshToken: 'test-fixture', email: 'studio@example.com' }));
}
async function fetchImpl(url, options) {
  const route = new URL(url).pathname;
  if (route.endsWith('/desktop/history/sync')) {
    return webSmoke ? webSmoke.upload(options) : Response.json({ id: 'fixture-web', changed: false });
  }
  if (route.endsWith('/desktop/history')) return webSmoke ? webSmoke.respond(options) : Response.json({ items: [], next: null });
  if (route.endsWith('/logout')) return Response.json({});
  if (route.endsWith('/status')) statusChecks++;
  if (route.endsWith('/token') && challenge) {
    const body = JSON.parse(options.body);
    assert.equal(body.code, 'smoke');
    assert.equal(createHash('sha256').update(body.code_verifier).digest('base64url'), challenge);
  }
  if (route.endsWith('/token')) return Response.json({ email: 'studio@example.com', refresh_token: 'fixture',
    access_token: 'fixture', expires_in: 1800 });
  if (route === '/v1/models') {
    catalogueChecks++;
    if (annual) await delay(900); // UI has rendered a GPT-only snapshot before the catalogue arrives.
    return Response.json({ data: annual ? [{ id: 'claude-fixture', synthos_claude_benefit: { tier: 'annual' } }] : [] });
  }
  if (route.endsWith('/status')) return Response.json({ plan: annual ? 'ultra' : 'plus', billing_mode: 'subscription',
    remaining_percent: 55, balance_usd: 0.55, wallet_balance_usd: 18.429, concurrency: 2, rpm_limit: 20,
    developer_enabled: true, email: 'studio@example.com' });
  if (route.endsWith('/plans.json')) return Response.json({ desktopClient: { version: updateVersion,
    downloads: { macosArm: '/billing/desktop/' + filename, windows: '/billing/desktop/' + filename } } });
  if (route.endsWith('/SHA256SUMS.txt')) return new Response(createHash('sha256').update(fixture).digest('hex') + '  ' + filename);
  if (route.endsWith('/' + filename)) return new Response(fixture, { headers: { 'content-length': String(fixture.length) } });
  throw new Error('Unexpected fixture request ' + route);
}

async function run(win, windowTray) {
  phase = 'renderer initialization';
  if (historyStage || (process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true')) win.showInactive();
  const web = win.webContents;
  web.on('render-process-gone', (_event, details) => abortSmoke(new Error(details.reason)));
  const js = source => web.executeJavaScript(source, true);
  const click = async selector => {
    const target = 'document.querySelector(' + JSON.stringify(selector) + ')';
    await wait(target + ' && !' + target + '.closest("[inert]") && !' + target + '.disabled');
    await js(target + '.click()');
  };
  const wait = async condition => {
    phase = 'waiting for ' + condition.slice(0, 150);
    const deadline = Date.now() + 15000;
    while (!await js('Boolean(' + condition + ')')) {
      if (Date.now() > deadline) throw new Error('Timed out: ' + condition + '\n' + await js('document.body.innerText.slice(-1000)'));
      await delay(50);
    }
  };
  const shot = async name => {
    phase = 'capturing ' + name;
    await js('document.fonts.ready.then(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))');
    await delay(240);
    const image = await web.capturePage();
    fs.writeFileSync(path.join(shots, name + '.png'), image.toPNG());
    fs.writeFileSync(path.join(shots, name + '-preview.png'), image.resize({ width: 1200 }).toPNG());
    console.log('Captured', name, image.getSize());
  };
  const type = (selector, value) => js('(()=>{const el=document.querySelector(' + JSON.stringify(selector) +
    '); el.focus();el.value=' + JSON.stringify(value) + ';el.dispatchEvent(new Event("input",{bubbles:true}))})()');
  const input = value => type('#prompt', value);
  const send = async value => { await input(value); await click('#send-button'); };
  const layout = async () => {
    const errors = await js('Array.from(document.querySelectorAll("html,body,.workbench,.sidebar,.main-header,.work-main,.composer-toolbar,.review-panel,.settings-dialog")).filter(e => e.clientWidth && e.scrollWidth > e.clientWidth + 1).map(e => [e.className,e.clientWidth,e.scrollWidth])');
    assert.deepEqual(errors, []);
    assert.ok(await js('document.querySelector(".review-panel").hidden || document.querySelector(".review-panel").getBoundingClientRect().left >= document.querySelector(".work-main").getBoundingClientRect().right - 1'), 'Review obscures the chat pane');
  };
  web.on('console-message', details => {
    if (details.level === 'error' || details.level === 'warning') console.log('Renderer:', details.message);
  });
  await wait('!document.querySelector("#workbench").hidden && document.querySelector("#model-select").value');
  await wait('document.querySelector("#account-plan-line").textContent.includes("剩余 55%")');
  for (const id of ['account-plan-line', 'menu-account-plan']) {
    assert.deepEqual(await js('(()=>{const el=document.getElementById("'+id+'");return [el.textContent,el.title]})()'),
      ['Plus · 剩余 55%', 'Plus · 剩余 55%']);
  }
  assert.doesNotMatch(await js('synthos.getStatus().then(v=>JSON.stringify(v))'), /usd|18\.42|0\.55/i);
  assert.equal(await js('!!document.querySelector("#model-select option[value^=claude-]")'), false);
  if (process.platform !== 'win32') assert.equal(windowTray, null);
  if (historyStage) return require('./history-smoke.cjs').run({ stage: historyStage, js, wait, click, shot, layout });
  if (webSmoke) return webSmoke.run({ js, wait, click, shot, type, layout, browserRequests, win });
  const testResearch = () => researchSmoke.run({ win, js, click, wait, input, send, shot, type, layout, delay, root, shots, browserRequests });
  if (process.env.SYNTHOS_SMOKE_RESEARCH === '1') return testResearch();
  await shot('start');
  await layout();
  assert.equal(await js('document.querySelector("#workbench").classList.contains("text-only")'), false);
  assert.ok(await js('document.querySelector("#new-text-chat")?.offsetWidth > 0'));
  await click('#new-text-chat');
  await wait('document.querySelector(".workbench.text-only") && !document.querySelector("#prompt").disabled');
  for (const id of ['permission-btn', 'terminal-toggle', 'attach-files', 'review-toggle', 'composer-workspace-btn', 'empty-project']) {
    assert.equal(await js('document.getElementById("' + id + '").offsetWidth'), 0, id);
  }
  await input('/rev');
  assert.equal(await js('document.querySelector("#completion-menu").hidden'), true);
  await input('/papers');
  assert.equal(await js('document.querySelector("#research-suggestion").hidden'), true);
  await input('');
  await layout();
  await shot('text-only');
  await click('#new-thread');
  await wait('!document.querySelector(".workbench.text-only") && document.querySelector("#attach-files").offsetWidth > 0');
  assert.ok(await js('!!document.querySelector("#review-toggle")'));
  await click('#menu-pick-workspace');
  await wait('document.querySelector("#header-workspace-label").textContent === "Atlas"');
  await wait('document.querySelector("#branch-name").textContent === "main"');
  await click('#review-toggle');
  await wait('document.querySelector(".diff-line.add")');
  await layout();
  await click('.review-file[title="format.ts"]');
  await wait('document.querySelector(".review-file[title=\\"format.ts\\"]").getAttribute("aria-pressed")==="true"');
  await shot('git');
  await click('#review-toggle');
  await click('#sidebar-toggle');
  await layout();
  await click('#sidebar-toggle');
  await input('@form');
  await wait('document.querySelector("#completion-menu button")');
  await click('#completion-menu button');
  await wait('document.querySelector(".attachment-chip")');
  await click('.attachment-chip-remove');
  await input('/rev');
  await wait('document.querySelector("#completion-menu button")?.textContent.includes("review")');
  await input('');
  await click('#review-toggle');
  await wait('document.querySelector(".diff-line.add")');
  await click('.review-file[title="format.ts"]');
  await wait('document.querySelector(".review-file[title=\\"format.ts\\"]").getAttribute("aria-pressed")==="true"');
  await click('#revert-file');
  await wait('document.querySelector("dialog[open]")');
  await click('#dialog-ok');
  await wait('document.querySelectorAll(".review-file").length === 1');
  assert.equal(fs.readFileSync(path.join(repo, file), 'utf8'), original);
  await click('#mode-button');
  await click('[data-mode="worktree"]');
  await wait('document.querySelector("#branch-name").textContent.startsWith("synthos/")');
  assert.equal(git('branch', '--show-current'), 'main');
  await click('#mode-button');
  await click('[data-mode="local"]');
  await wait('document.querySelector("#branch-name").textContent === "main"');
  await click('#menu-reset-workspace');
  await wait('document.querySelector("#header-workspace-label").textContent === "默认工作区"');
  const initialChecks = statusChecks;
  await send('整理工作区中的文档');
  await wait('document.querySelector(".approval-card button:not(:disabled)")');
  await click('#new-thread');
  await wait('!document.querySelector(".approval-card") && document.querySelector(".thread-row.pending")');
  await send('检查第二个工作区');
  await wait('document.querySelectorAll(".thread-row.pending").length === 2');
  await wait('document.querySelectorAll(".thread-tab .tab-dot.pending").length === 2');
  await shot('parallel');
  await click('#stop-button');
  await wait('document.querySelectorAll(".thread-row.pending").length === 1 && document.querySelector(".turn-summary")?.textContent.includes("停止")');
  await click('.thread-tab.active .tab-close');
  await wait('document.querySelector("#thread-tabs").hidden && document.querySelector(".thread-row.active.pending")');
  await wait('document.querySelector(".approval-card button:not(:disabled)")');
  await click('.approval-actions button.secondary');
  await wait('document.querySelector(".snapshot-undo:not(:disabled)")');
  const cwd = await js('window.synthos.getWorkState().then(s => s.workspace)');
  assert.ok(statusChecks > initialChecks, 'The status endpoint must be polled immediately at turn end');
  assert.equal(fs.readFileSync(path.join(cwd, '文档索引.md'), 'utf8'), '# 文档索引\n');
  await shot('snapshots');
  await click('.snapshot-undo');
  await wait('document.querySelector(".snapshot-undo:disabled")?.textContent === "已撤销"');
  assert.equal(fs.existsSync(path.join(cwd, '文档索引.md')), false);
  console.log('Phase 1 OK');
  const context = selector => js('document.querySelector(' + JSON.stringify(selector) + ').dispatchEvent(new MouseEvent("contextmenu", {bubbles:true,cancelable:true,clientX:170,clientY:250}))');
  const choose = async id => {
    const selector = '#float-menu [data-action="' + id + '"]';
    await wait('!document.querySelector("#float-menu").hidden && !!document.querySelector(' + JSON.stringify(selector) + ')');
    await click(selector);
  };
  const projectSelector = '.thread-group:nth-of-type(2) .project-row';
  await context(projectSelector);
  await wait('!document.querySelector("#float-menu").hidden');
  assert.equal(await js('document.querySelector("#float-menu [data-action=worktree]").disabled'), false);
  await shot('project-menu');
  await choose('new');
  await wait('document.querySelector("#header-workspace-label").textContent === "Atlas"');
  await wait('document.querySelector("#app-toast").hidden');
  await click('.thread-row.active .thread-more');
  await choose('rename');
  await wait('document.querySelector("#input-dialog").open');
  await type('#dialog-text', '统一订单金额格式');
  await click('#dialog-ok');
  await wait('document.querySelector("#thread-title").textContent === "统一订单金额格式"');
  await context('.thread-row.active');
  await choose('pin');
  await wait('document.querySelector(".thread-row.active .thread-select svg")');
  await click('.thread-row.active .thread-more');
  await shot('thread-menu');
  await choose('unpin');
  await wait('!document.querySelector(".thread-row.active .thread-select svg")');
  const shortcut = require('electron').Menu.getApplicationMenu().items.flatMap(i => i.submenu?.items || [])
    .find(i => i.accelerator === 'CmdOrCtrl+J');
  assert.ok(shortcut);
  shortcut.click();
  await wait('!document.querySelector("#terminal-drawer").hidden');
  await type('#terminal-command', 'git branch --show-current');
  await click('#terminal-run');
  await wait('document.querySelector("#terminal-log").textContent.includes("main") && document.querySelector("#terminal-stop").hidden');
  await layout();
  await shot('terminal');
  await click('#terminal-toggle');
  await context('.thread-row.active');
  await choose('archive');
  await wait('document.querySelector(".archived-threads")');
  await click('.archived-threads summary');
  await context('.archived-threads .thread-row');
  await choose('restore');
  await wait('!document.querySelector(".archived-threads")');
  await click('#new-thread');
  await wait('!document.querySelector("#prompt").disabled');
  await send('Test stopping a running task');
  await wait('document.querySelector(".thread-row.active.pending")');
  if (process.platform === 'win32') {
    const { tray, menu } = windowTray;
    assert.ok(tray instanceof Tray && !tray.isDestroyed());
    const originalId = await js('synthos.getWorkState().then(s=>s.localId)');
    win.showInactive();
    for (const restore of [() => tray.emit('click'), () => menu.getMenuItemById('tray-show').click(),
      () => app.emit('second-instance')]) {
      win.close();
      await delay(150);
      assert.ok(!win.isDestroyed() && !win.isVisible(), 'X must keep the active task in the tray');
      restore();
      await delay(150);
      assert.ok(win.isVisible());
      assert.equal(await js('synthos.getWorkState().then(s=>s.running && s.localId)'), originalId);
      assert.ok(await js('!!document.querySelector(".thread-row.active.pending")'));
    }
    // A hidden Windows HWND stops producing frames after setSize. Keep the
    // restored window visible through the remaining layout / capture checks.
    assert.ok(win.isVisible());
    console.log('Windows native tray close, restore, second launch and pending task OK');
  }
  await context('.thread-row.active');
  await choose('delete');
  await wait('document.querySelector("#input-dialog").open');
  await click('#dialog-ok');
  await wait('document.querySelector("#dialog-ok").textContent.includes("停止") && document.querySelector("#input-dialog").open');
  await click('#dialog-ok');
  await wait('!document.querySelector(".thread-row.pending") && !document.querySelector("#input-dialog").open');
  await wait('!document.querySelector("#workbench").innerText.includes("Test stopping a running task")');
  assert.equal(await js('synthos.getProjects().then(p=>p.threads.some(t=>t.title==="Test stopping a running task"))'), false);
  console.log('Phase 2 OK');
  const setSelect = (selector, value) => js('(()=>{const el=document.querySelector(' + JSON.stringify(selector) +
    '); el.value=' + JSON.stringify(value) + '; el.dispatchEvent(new Event("change",{bubbles:true}))})()');
  const openSettings = async tab => {
    await click('#account-trigger');
    await click('#menu-settings');
    await wait('!document.querySelector("#settings-backdrop").hidden');
    await click('[data-settings-tab="' + tab + '"]');
  };
  await openSettings('general');
  await wait('document.querySelector("#settings-workspace-root").textContent.includes("Workspace")');
  await click('[data-settings-tab="appearance"]');
  await click('[data-theme-value="light"]');
  await wait('document.documentElement.dataset.theme === "light"');
  await setSelect('#pref-fontSize', '16');
  await wait('document.documentElement.style.getPropertyValue("--message") === "16px"');
  await click('#pref-compact');
  await wait('document.documentElement.classList.contains("compact")');
  await click('#pref-compact');
  await wait('!document.documentElement.classList.contains("compact")');
  await shot('appearance');
  await click('[data-settings-tab="models"]');
  await setSelect('#pref-effort', 'high');
  await wait('document.querySelector("#pref-effort").value === "high"');
  await shot('models');
  await click('[data-settings-tab="git"]');
  await wait('document.querySelector("#pref-snapshots").value === "10"');
  await shot('git-settings');
  await click('[data-settings-tab="account"]');
  await wait('document.querySelector("#settings-plan").textContent.includes("剩余 55%")');
  assert.doesNotMatch(await js('document.querySelector("[data-settings-page=account]").innerText'), /\$|USD|并发|每分钟/);
  await click('#update-check-btn');
  await wait('!document.querySelector("#update-download-btn").hidden');
  await shot('updates');
  await click('#settings-close');
  await click('#account-trigger');
  await js('document.querySelector("#menu-more-wrap").dispatchEvent(new MouseEvent("mouseenter"))');
  await wait('!document.querySelector("#account-submenu").hidden && !document.querySelector("#avatar-update-dot").hidden');
  await shot('account');
  await click('#menu-update');
  await wait('!document.querySelector("#settings-backdrop").hidden && document.querySelector("#settings-update-section").offsetWidth');
  await click('#update-download-btn');
  await wait('!document.querySelector("#update-install-btn").hidden && !document.querySelector("#update-install-btn").disabled');
  await shot('update-ready');
  await click('#update-install-btn');
  await delay(300);
  assert.equal(opened, true);
  await click('#settings-close');
  await click('#skills');
  await wait('!document.querySelector("#library").hidden');
  await click('#new-skill');
  await type('#skill-name', 'check-order');
  await type('#skill-description', '检查金额计算和货币格式');
  await type('#skill-body', '检查边界情况并汇总结果。');
  await click('#save-skill');
  await wait('document.querySelector(".skill-row")');
  await click('.skill-row input[type=checkbox]');
  await wait('!document.querySelector(".skill-row input[type=checkbox]").checked');
  await shot('skills-disabled');
  await click('.skill-row input[type=checkbox]');
  await wait('document.querySelector(".skill-row input[type=checkbox]").checked');
  await shot('skills');
  await click('#library-close');
  await input('/check');
  await wait('document.querySelector("#completion-menu button")?.textContent.includes("check-order")');
  await shot('completion');
  await click('#completion-menu button');
  assert.equal(await js('document.querySelector("#prompt").value'), '/check-order ');
  await input('');
  await click('#automations');
  await click('#new-automation');
  await type('#automation-name', '每日变更摘要');
  await type('#automation-prompt', '汇总今天的变更并列出待审查项');
  await click('#save-automation');
  await wait('document.querySelector(".job-row")');
  await click('.job-row [data-job=pause]');
  await wait('document.querySelector("[data-job=resume]")');
  const activeId = await js('synthos.getWorkState().then(s=>s.localId)');
  await click('[data-job=run]');
  await wait('document.querySelector(".queue-entry")');
  const outcome = await js('synthos.getAutomations().then(s=>s.queue[0])');
  assert.equal(outcome.status, 'completed', outcome.summary);
  assert.match(outcome.summary, /已检查订单金额格式/);
  assert.equal(await js('synthos.getWorkState().then(s=>s.localId)'), activeId);
  await shot('automations');
  await click('.queue-entry [data-job=open]');
  await wait('document.querySelector("#library").hidden && document.querySelector("#thread-title").textContent.includes("每日变更摘要")');
  await click('#automations');
  await click('.queue-entry [data-job=dismiss]');
  await wait('!document.querySelector(".queue-entry")');
  await click('[data-job=delete]');
  await wait('document.querySelector("#input-dialog").open');
  await click('#dialog-ok');
  await wait('!document.querySelector(".job-row")');
  await click('#library-close');
  await layout();
  await shot('light');
  phase = 'resizing the narrow window';
  win.setSize(820, 600);
  await delay(300);
  await layout();
  console.log('Checked narrow layout', win.getContentSize(), win.isVisible());
  await shot('narrow');
  await click('#sidebar-toggle');
  assert.equal(await js('document.querySelector(".review-panel").hidden'), true);
  assert.ok(await js('document.querySelector(".sidebar").offsetWidth > 0'));
  await layout();
  await click('#review-toggle');
  win.setSize(1000, 670);
  await delay(250);
  await layout();
  win.setSize(1376, 868);
  await openSettings('general');
  await setSelect('#pref-language', 'en');
  await wait('document.querySelector("#new-thread").innerText.includes("New")');
  assert.equal(await js('document.querySelector("#research").textContent.trim()'), 'Research');
  assert.equal(await js('document.querySelector("#papers-tab").textContent.trim()'), 'Local PDFs');
  assert.equal(await js('document.querySelector("#scholar-import").textContent.trim()'), 'Add downloaded PDFs');
  await click('[data-settings-tab="git"]');
  await wait('document.querySelector("#settings-page-title").textContent.includes("Git &")');
  await click('[data-settings-tab="general"]');
  assert.match(await js('document.querySelector("#prompt").placeholder'), /Describe a task/);
  await setSelect('#pref-language', 'zh-CN');
  await wait('document.querySelector("#new-thread").innerText.includes("新对话")');
  assert.equal(await js('document.querySelector("#research").textContent.trim()'), '文献助手');
  assert.equal(await js('document.querySelector("#settings-page-title").textContent.trim()'), '常规');
  await click('#settings-close');
  console.log('Phase 3 OK');

  // Check a complete edit → review → comment cycle in the disposable repo.
  await js('[...document.querySelectorAll(".thread-select")].find(b=>b.textContent.includes("统一订单金额格式")).click()');
  await wait('document.querySelector("#thread-title").textContent === "统一订单金额格式" && !document.querySelector("#prompt").disabled');
  const selectedId = await js('synthos.getWorkState().then(s=>s.localId)');
  await click('#open-menu');
  await wait('!document.querySelector("#float-menu").hidden');
  assert.deepEqual(await js('Array.from(document.querySelectorAll("#float-menu button"),b=>b.dataset.action)'),
    ['vscode', 'cursor', 'folder', 'terminal']);
  await click('#environment');
  await wait('document.querySelector("#float-menu [data-mode=worktree]")?.disabled === false');
  await click('[data-mode=local]');
  await click('#permission-btn');
  await click('[data-permission-mode=ask]');
  await wait('document.querySelector("#permission-btn").dataset.permissionMode === "ask"');
  await click('#permission-btn');
  await click('[data-permission-mode=full]');
  await wait('document.querySelector("#input-dialog").open');
  await click('#input-dialog [value=cancel]');
  await wait('!document.querySelector("#input-dialog").open');
  assert.equal(await js('synthos.getWorkState().then(s=>s.permissionMode)'), 'ask');
  await click('#permission-btn');
  await click('[data-permission-mode=auto]');
  await wait('document.querySelector("#permission-btn").dataset.permissionMode === "auto"');
  await setSelect('#effort', 'high');
  await wait('document.querySelector("#effort").value === "high"');
  await send('/check-order 让订单金额支持不同币种，并补上边界测试。');
  await wait('document.querySelector(".turn-summary")?.textContent.includes("任务完成")');
  await click('.command-card > summary');
  await wait('document.querySelector(".command-output").innerText.includes("format.ts:1")');
  await click('.command-card > summary');
  await click('.file-card > summary');
  if (!await js('document.querySelector(".file-card .file-row").open')) await click('.file-card .file-row > summary');
  await wait('document.querySelector(".file-row[open] .diff")?.innerText.includes("Intl.NumberFormat")');
  assert.equal(await js('getComputedStyle(document.querySelector(".file-row .diff-line")).display'), 'block');
  assert.equal(await js('getComputedStyle(document.querySelector(".agent-text")).fontSize'), '16px');
  await click('.file-card > summary');
  await click('.turn-summary .summary-actions button:last-child');
  await wait('document.querySelector("#scope").value === "last" && document.querySelectorAll(".review-file").length === 2');
  await click('.review-file[title="format.ts"]');
  await wait('document.querySelector("#review-body .diff-line.add")?.textContent.includes("export function")');
  await layout();
  assert.equal(await js('document.querySelector("#settings-backdrop").hidden'), true);
  await shot('review-light');
  await openSettings('appearance');
  await click('[data-theme-value="dark"]');
  await wait('document.documentElement.dataset.theme === "dark"');
  await click('#settings-close');
  await layout();
  await shot('review-dark');
  await click('#terminal-toggle');
  await wait('document.querySelector("#terminal-log").textContent.includes("format.ts:1")');
  await shot('tool-output');
  await click('#terminal-close');
  await click('#permission-btn');
  await shot('approvals');
  await click('#permission-btn');
  await click('.review-file[title="format.test.ts"]');
  await wait('document.querySelector(".file-tools .file-name").title === "format.test.ts"');
  await click('.hunk-head button');
  await wait('document.querySelector("#input-dialog").open');
  await click('#dialog-ok');
  await wait('document.querySelectorAll(".review-file").length === 1 && document.querySelector(".file-tools .file-name").title === "format.ts"');
  assert.equal(fs.readFileSync(path.join(repo, 'format.test.ts'), 'utf8'), 'expect(formatPrice(5)).toBe("$5.00")\n');
  await setSelect('#scope', 'all');
  await wait('document.querySelectorAll(".review-file").length === 2');
  assert.equal(await js('document.querySelector(".file-tools .file-name").title'), 'format.ts');
  await click('#stage-file');
  await wait('!document.querySelector("#generate-message").disabled');
  await click('#generate-message');
  const commit = await js('document.querySelector("#commit-message").value');
  assert.match(commit, /format\.ts/);
  await setSelect('#scope', 'staged');
  await wait('document.querySelectorAll(".review-file").length === 1 && document.querySelector(".file-tools .file-name").title === "format.ts"');
  await shot('staged');
  await click('#commit');
  await wait('document.querySelector("#input-dialog").open');
  await click('#dialog-ok');
  await wait('!document.querySelector("#input-dialog").open && document.querySelector("#review-body").innerText.includes("暂存区为空")');
  assert.equal(git('log', '-1', '--pretty=%s'), commit);
  assert.equal(git('show', '--name-only', '--format=', 'HEAD'), 'format.ts');
  await setSelect('#scope', 'last');
  await wait('document.querySelector("#review-body .diff-line.add")?.textContent.includes("export function")');
  await click('#review-body .diff-line.add');
  await wait('document.querySelector("#input-dialog").open');
  await type('#dialog-text', '解释默认币种');
  await shot('comment');
  await click('#dialog-ok');
  await wait('document.querySelector("#timeline").textContent.includes("默认使用 USD") && document.querySelectorAll(".turn-summary").length === 2');
  await send('/review');
  await wait('document.querySelector("#timeline").textContent.includes("已完成只读审查") && document.querySelectorAll(".turn-summary").length === 3');
  await send('/compact');
  await wait('document.querySelector("#timeline").textContent.includes("对话已压缩") && document.querySelector("#stop-button").hidden');
  await send('/clear');
  await wait('!document.querySelector(".turn-summary") && document.querySelector("#thread-title").textContent === "新对话"');
  assert.notEqual(await js('synthos.getWorkState().then(s=>s.localId)'), selectedId);
  assert.ok(await js('synthos.getProjects().then(p=>p.threads.some(t=>t.title==="统一订单金额格式"))'));
  console.log('Edit, review, Git, slash commands OK');

  await send('用浏览器打开亚马逊');
  await wait('document.querySelector(".turn-summary")?.textContent.includes("已发送打开请求") && document.querySelector("#stop-button").hidden');
  assert.equal(browserRequests.length, 1);
  assert.match(browserRequests[0], /^https:\/\/www\.amazon\.(?:co\.jp|com)\/$/);
  assert.equal(await js('synthos.getWorkState().then(s => s.threadId)'), null);
  assert.ok(await js('document.querySelector(".agent-text").textContent.includes("系统默认浏览器")'));
  assert.ok(!await js('!!document.querySelector(".command-card,.turn-usage,.approval-card,.retrying")'));
  await layout();
  await wait('document.querySelector("#app-toast").hidden');
  await shot('browser-local');
  await send('打开 http://example.invalid/guide');
  await wait('document.querySelector(".approval-card.high-risk .command-line")?.textContent === "http://example.invalid/guide"');
  assert.equal(await js('getComputedStyle(document.querySelector(".approval-card .command-line"),"::before").content'), 'none');
  await shot('browser-approval');
  await click('.approval-actions .secondary');
  await wait('document.querySelector("#timeline").innerText.includes("任务已停止") && document.querySelector("#stop-button").hidden');
  assert.equal(browserRequests.length, 1);
  await send('打开 https://unavailable.invalid/');
  await wait('document.querySelector("#timeline").innerText.includes("请检查默认浏览器设置") && document.querySelector("#stop-button").hidden');
  await wait('document.querySelector(".timeline-error .link-button")?.textContent === "复制网址"');
  assert.equal(await js('document.querySelector(".timeline-error .link-button").title'), 'https://unavailable.invalid/');
  await shot('browser-fallback');
  // Keep the machine clipboard unchanged even when exercising the copy button.
  await js('Object.defineProperty(navigator, "clipboard", {configurable:true,value:{writeText: async value => { window.copiedURL = value }}}); true');
  try {
    await click('.timeline-error .link-button');
    await wait('window.copiedURL === "https://unavailable.invalid/"');
  } finally { await js('delete navigator.clipboard; delete window.copiedURL; true'); }
  assert.equal(browserRequests.length, 2);
  assert.equal(await js('synthos.getWorkState().then(s => s.running)'), false);
  assert.ok(!await js('!!document.querySelector(".command-card,.turn-usage,.retrying")'));
  await send('/clear');
  await wait('!document.querySelector(".turn-summary") && document.querySelector("#thread-title").textContent === "新对话"');
  console.log('Local browser routing, denial and one-shot failure OK (mock OS opener)');
  await testResearch();
  const beforeMessage = browserRequests.length;
  await send('测试资料链接');
  await wait('document.querySelectorAll(".agent-text .message-link").length === 2 && document.querySelector("#stop-button").hidden');
  assert.equal(await js('document.querySelector(".agent-text h2")?.textContent'), '资料核验');
  assert.equal(await js('document.querySelector(".agent-text blockquote")?.textContent'), '只读示例');
  assert.equal(await js('document.querySelectorAll(".agent-text ol li").length'), 2);
  assert.equal(await js('document.querySelectorAll(".agent-text tbody tr").length'), 2);
  assert.equal(await js('document.querySelector(".agent-text td strong")?.textContent'), '输入');
  await js('Object.defineProperty(navigator, "clipboard", {configurable:true,value:{writeText: async value => { window.copiedText = value }}}); true');
  try {
    await click('.message-code-copy');
    assert.equal(await js('window.copiedText'), 'console.log("<test>");');
    await click('.message-answer-copy');
    assert.match(await js('window.copiedText'), /^## 资料核验[\s\S]*\*\*输入\*\*[\s\S]*javascript:alert/);
  } finally { await js('delete navigator.clipboard; delete window.copiedText; true'); }
  const shorterLink = await js('synthos.getWorkState().then(s=>{const msg=s.history.find(m=>m.type==="agent-message"); return {localId:s.localId,turnId:msg.turnId,itemId:msg.itemId,href:"https://papers.example.invalid"};})');
  assert.ok(!await js('!!document.querySelector(".agent-text a,.agent-text img,.agent-text code .message-link")'));
  assert.equal(browserRequests.length, beforeMessage);
  const realConfirmation = dialog.showMessageBox;
  dialog.showMessageBox = async (_, options) => {
    assert.ok(options.detail.includes('https://papers.example.invalid/articles/1'));
    return { response: 0 };
  };
  try {
    assert.equal(await js('synthos.openMessageLink(' + JSON.stringify(shorterLink) + ').then(()=>false,()=>true)'), true);
    await click('.message-link');
    await wait('document.querySelector("#app-toast").textContent.includes("交给系统")');
    assert.equal(browserRequests.at(-1), 'https://papers.example.invalid/articles/1');
    assert.equal(browserRequests.length, beforeMessage + 1);
  } finally { dialog.showMessageBox = realConfirmation; }
  await send('/clear');
  await wait('!document.querySelector(".turn-summary") && document.querySelector("#thread-title").textContent === "新对话"');

  const position = await js('(()=>{ const r=document.querySelector("#prompt").getBoundingClientRect(); return {x:r.x+12,y:r.y+12}; })()');
  web.debugger.attach('1.3');
  try {
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await web.debugger.sendCommand('Input.dispatchDragEvent', { type, ...position,
        data: { items: [], files: [externalFile], dragOperationsMask: 1 } });
    }
  } finally { web.debugger.detach(); }
  await wait('document.querySelector(".attachment-chip")?.textContent.includes("订单")');
  const copy = path.join(repo, path.basename(externalFile));
  assert.equal(fs.readFileSync(copy, 'utf8'), 'fixture');
  fs.writeFileSync(copy, 'edited locally');
  assert.equal(fs.readFileSync(externalFile, 'utf8'), 'fixture');
  await click('#attach-files');
  await wait('document.querySelectorAll(".attachment-chip").length === 2');
  await click(projectSelector + ' .project-more-btn');
  await choose('remove');
  await wait('document.querySelector("#input-dialog").open');
  await click('#dialog-ok');
  await wait('document.querySelectorAll(".thread-group").length === 1 && document.querySelector("#header-workspace-label").textContent === "默认工作区"');
  assert.equal(fs.readFileSync(copy, 'utf8'), 'edited locally');
  await click('#project-add');
  await wait('document.querySelector("#header-workspace-label").textContent === "Atlas" && document.querySelector("#projects-list").textContent.includes("统一订单金额格式")');
  await click('#account-trigger');
  await click('#menu-logout');
  await wait('!document.querySelector("#login-screen").hidden && document.querySelector("#workbench").hidden');
  assert.equal(await js('synthos.getWorkState().catch(e=>e.code)'), 'INVALID_DESKTOP_TOKEN');
  assert.equal(await js('synthos.getResearch().catch(e=>e.code)'), 'INVALID_DESKTOP_TOKEN');
  assert.equal(await js('document.querySelectorAll(".paper-row").length'), 0);
  await shot('login');
  annual = true;
  await click('#login-button');
  await wait('!document.querySelector("#workbench").hidden && document.querySelector("#projects-list").textContent.includes("统一订单金额格式")');
  assert.ok(challenge);
  console.log('Native drag, file picker, project persistence and login callback OK');
  await wait('document.querySelector("#model-select option[value=claude-fixture]")');
  assert.equal(await js('synthos.getResearch().then(r=>r.hits.length+r.papers.length+r.usage.input_tokens)'), 0);
  assert.equal(catalogueChecks, 2);
  await openSettings('general');
  await wait('document.querySelector("#pref-model option[value=claude-fixture]")');
  await setSelect('#pref-model', 'claude-fixture');
  await wait('document.querySelector("#pref-model").value==="claude-fixture"');
  await click('#settings-close');
  await click('#new-thread');
  await wait('document.querySelector("#model-select").value==="claude-fixture"');
  await setSelect('#model-select', 'gpt-6.2-sol');
  await wait('!document.querySelector("#model-select").disabled && document.querySelector("#model-select").value==="gpt-6.2-sol"');
  await setSelect('#model-select', 'claude-fixture');
  await wait('!document.querySelector("#model-select").disabled && document.querySelector("#model-select").value==="claude-fixture"');
  await layout();
  await send('Annual model smoke');
  await wait('document.querySelector(".agent-text")?.textContent.includes("Annual fixture OK") && document.querySelector(".turn-summary")');
  await shot('annual');
  assert.equal(catalogueChecks, 2);
  await click('#account-trigger');
  await click('#menu-logout');
  await wait('!document.querySelector("#login-screen").hidden');
  annual = false;
  await click('#login-button');
  await wait('!document.querySelector("#workbench").hidden && document.querySelector("#model-select option")');
  await wait('!document.querySelector("#model-select option[value^=claude-]")');
  assert.ok(!await js('synthos.getWorkState().then(s=>s.models.includes("claude-fixture"))'));
  await wait('document.querySelector("#model-select").selectedOptions[0]?.disabled');
  await input('Must not silently send with a different model');
  assert.ok(await js('document.querySelector("#send-button").disabled'));
  await send('用浏览器打开 https://example.invalid');
  await wait('document.querySelector("#timeline").textContent.includes("已发送打开请求") && document.querySelector("#stop-button").hidden');
  assert.equal(browserRequests.at(-1), 'https://example.invalid/');
  assert.equal(await js('synthos.getWorkState().then(s=>s.model)'), 'claude-fixture');
  assert.ok(await js('document.querySelector("#model-select").selectedOptions[0]?.disabled'));
  console.log('Annual-only picker, default, selected Codex model, round trip and revocation OK');
  phase = 'quitting Electron';
}
module.exports = { authorize, configure, run, fetchImpl, openBrowser, codexPath: process.env.npm_node_execpath,
  fetchLiterature: researchSmoke.fetchLiterature, fetchExtraction: researchSmoke.fetchExtraction,
  codexArgs: [path.resolve(__dirname, 'smoke-host.cjs'), root],
  updater: { fetchImpl, tmpDir: path.join(root, 'updates'), openPath: async () => { opened = true; return ''; },
    spawnDetached: () => { opened = true; }, quit: () => {} } };
