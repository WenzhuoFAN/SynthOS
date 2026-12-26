'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createUpdater, compareSemver, isAllowedDownloadUrl, parseSums } = require('../src/main/updater');

const BASE = 'https://synthos.example.invalid';
const MAC_FILE = 'SynthOS-0.3.3-mac-arm64.dmg';
const WIN_FILE = 'SynthOS-0.3.3-win-x64.exe';
const PAYLOAD = Buffer.alloc(256 * 1024, 7);
const sha = buf => createHash('sha256').update(buf).digest('hex');

function site({ version = '0.3.3', payload = PAYLOAD, sums, html = {}, slow = false, plansOverride } = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const href = String(url);
    calls.push(href);
    const pathname = new URL(href).pathname;
    const reply = (body, type, extra = {}) => new Response(body, { status: 200, headers: { 'content-type': type, ...extra } });
    if (html[pathname]) return reply('<!doctype html><html></html>', 'text/html; charset=utf-8');
    if (pathname === '/billing/plans.json') {
      return reply(JSON.stringify(plansOverride || { desktopClient: { version, downloads: {
        macosArm: '/billing/desktop/' + MAC_FILE, macosIntel: '', windows: '/billing/desktop/' + WIN_FILE } } }), 'application/json');
    }
    if (pathname === '/billing/desktop/SHA256SUMS.txt') {
      return reply(sums ?? `${sha(payload)}  ${MAC_FILE}\n${sha(payload)}  ${WIN_FILE}\n`, 'text/plain; charset=utf-8');
    }
    if (pathname.startsWith('/billing/desktop/SynthOS-')) {
      const chunks = [];
      for (let i = 0; i < payload.length; i += 16 * 1024) chunks.push(payload.subarray(i, i + 16 * 1024));
      const stream = new ReadableStream({
        async pull(controller) {
          if (options.signal?.aborted) { controller.error(options.signal.reason); return; }
          if (slow) await new Promise(r => setTimeout(r, 20));
          const next = chunks.shift();
          if (next) controller.enqueue(new Uint8Array(next)); else controller.close();
        }
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/octet-stream', 'content-length': String(payload.length) } });
    }
    return reply('<!doctype html>', 'text/html');
  };
  return { fetchImpl, calls };
}

function make(opts = {}, siteOpts = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-upd-'));
  const events = [];
  const { fetchImpl, calls } = site(siteOpts);
  const actions = [];
  const updater = createUpdater({ currentVersion: '0.3.2', platform: 'darwin', arch: 'arm64', baseUrl: BASE, fetchImpl, tmpDir,
    progressIntervalMs: 0, onChange: s => events.push(s), openPath: async f => { actions.push(['open', f]); return ''; },
    spawnDetached: (f, a) => actions.push(['spawn', f, a]), quit: () => actions.push(['quit']), ...opts });
  return { updater, tmpDir, events, calls, actions };
}

test('semver comparison follows precedence rules', () => {
  assert.ok(compareSemver('0.3.2', '0.3.1') > 0);
  assert.ok(compareSemver('0.10.0', '0.9.9') > 0);
  assert.ok(compareSemver('1.0.0', '1.0.0-rc.1') > 0);
  assert.ok(compareSemver('1.0.0-rc.2', '1.0.0-rc.10') < 0);
  assert.ok(compareSemver('1.0.0-alpha', '1.0.0-alpha.1') < 0);
  assert.equal(compareSemver('0.3.2', 'v0.3.2'), 0);
  assert.equal(compareSemver('0.3', '0.3.1'), null);
  assert.equal(compareSemver('latest', '0.3.1'), null);
});

test('download URL allowlist only accepts this platform installer on the site', () => {
  const mac = { baseUrl: BASE, platform: 'darwin', arch: 'arm64' };
  const win = { baseUrl: BASE, platform: 'win32', arch: 'x64' };
  assert.equal(isAllowedDownloadUrl('/billing/desktop/' + MAC_FILE, mac), true);
  assert.equal(isAllowedDownloadUrl(BASE + '/billing/desktop/' + MAC_FILE, mac), true);
  assert.equal(isAllowedDownloadUrl('/billing/desktop/' + WIN_FILE, win), true);
  for (const bad of [
    '/billing/desktop/' + WIN_FILE,                                   // wrong platform
    'http://synthos.example.invalid/billing/desktop/' + MAC_FILE,
    'https://evil.example/billing/desktop/' + MAC_FILE,
    'https://synthos.example.invalid.evil.example/billing/desktop/' + MAC_FILE,
    'https://user:pw@synthos.example.invalid/billing/desktop/' + MAC_FILE,
    'https://synthos.example.invalid:8443/billing/desktop/' + MAC_FILE,
    '/billing/desktop/../desktop/' + MAC_FILE.replace('SynthOS', 'Evil'),
    '/billing/desktop/%2e%2e/' + MAC_FILE,
    '/billing/desktop/' + MAC_FILE + '?x=1',
    '/billing/desktop/' + MAC_FILE + '#a',
    '/billing/desktop/Other-0.3.3-mac-arm64.dmg',
    '/billing/desktop/SynthOS-0.3.3-mac-arm64.pkg',
    '/billing/' + MAC_FILE,
    '//evil.example/billing/desktop/' + MAC_FILE,
    ''
  ]) assert.equal(isAllowedDownloadUrl(bad, mac), false, bad);
  assert.equal(isAllowedDownloadUrl('/billing/desktop/' + MAC_FILE, { baseUrl: BASE, platform: 'linux', arch: 'x64' }), false);
});

test('SHA256SUMS parsing keeps exact filenames', () => {
  const sums = parseSums(`${'a'.repeat(64)}  ${MAC_FILE}\r\nnot a line\n${'B'.repeat(64)} *${WIN_FILE}\n`);
  assert.equal(sums.get(MAC_FILE), 'a'.repeat(64));
  assert.equal(sums.get(WIN_FILE), 'b'.repeat(64));
  assert.equal(sums.size, 2);
});

test('check reports available / up-to-date and silent errors are swallowed', async () => {
  const { updater } = make();
  const available = await updater.check({ silent: true });
  assert.equal(available.status, 'available');
  assert.equal(available.latestVersion, '0.3.3');
  assert.equal(available.fileName, MAC_FILE);
  const same = make({}, { version: '0.3.2' });
  assert.equal((await same.updater.check()).status, 'up-to-date');
  const html = make({}, { html: { '/billing/plans.json': true } });
  assert.equal((await html.updater.check({ silent: true })).status, 'idle');
  const manual = await html.updater.check({ silent: false });
  assert.equal(manual.status, 'error');
  assert.match(manual.error.message, /无法连接更新服务器/);
  const hostile = make({}, { plansOverride: { desktopClient: { version: '9.9.9', downloads: { macosArm: 'https://evil.example/SynthOS-9.9.9-mac-arm64.dmg' } } } });
  const blocked = await hostile.updater.check();
  assert.equal(blocked.status, 'error');
  assert.match(blocked.error.message, /不在允许范围/);
  assert.ok(!hostile.calls.some(u => u.includes('evil.example')));
});

test('download streams with progress, verifies sha256 and opens the dmg on macOS', async () => {
  const { updater, tmpDir, events, actions } = make();
  fs.writeFileSync(path.join(tmpDir, 'SynthOS-0.1.0-mac-arm64.dmg'), 'old');
  fs.writeFileSync(path.join(tmpDir, 'SynthOS-0.3.3-mac-arm64.dmg.part'), 'stale');
  await updater.check();
  const ready = await updater.download();
  assert.equal(ready.status, 'ready');
  assert.equal(ready.action, 'open');
  assert.ok(events.some(e => e.status === 'downloading' && e.progress.transferred > 0 && e.progress.percent < 100));
  assert.ok(events.some(e => e.status === 'verifying'));
  assert.deepEqual(fs.readdirSync(tmpDir), [MAC_FILE]);
  assert.equal(await updater.install(), true);
  assert.deepEqual(actions, [['open', path.join(tmpDir, MAC_FILE)]]);
});

test('Windows install launches the verified NSIS installer silently and quits', async () => {
  const { updater, tmpDir, actions } = make({ platform: 'win32', arch: 'x64' });
  await updater.check();
  assert.equal((await updater.download()).action, 'install');
  await updater.install();
  assert.deepEqual(actions, [['spawn', path.join(tmpDir, WIN_FILE), ['/S', '--force-run']], ['quit']]);
});

test('tampered installer or missing checksum is rejected and deleted', async () => {
  for (const siteOpts of [{ sums: `${'0'.repeat(64)}  ${MAC_FILE}\n` }, { sums: `${sha(PAYLOAD)}  other.dmg\n` },
    { html: { '/billing/desktop/SHA256SUMS.txt': true } }]) {
    const { updater, tmpDir, actions } = make({}, siteOpts);
    await updater.check();
    const result = await updater.download();
    assert.equal(result.status, 'error');
    assert.deepEqual(fs.readdirSync(tmpDir), [], JSON.stringify(siteOpts));
    await assert.rejects(updater.install(), /尚未准备好/);
    assert.deepEqual(actions, []);
  }
  const htmlDownload = make({}, { html: { ['/billing/desktop/' + MAC_FILE]: true } });
  await htmlDownload.updater.check();
  assert.equal((await htmlDownload.updater.download()).status, 'error');
  assert.deepEqual(fs.readdirSync(htmlDownload.tmpDir), []);
});

test('install refuses a file modified after verification', async () => {
  const { updater, tmpDir, actions } = make();
  await updater.check();
  await updater.download();
  fs.appendFileSync(path.join(tmpDir, MAC_FILE), 'tamper');
  await assert.rejects(updater.install(), /校验失败/);
  assert.equal(fs.existsSync(path.join(tmpDir, MAC_FILE)), false);
  assert.equal(updater.state().status, 'error');
  assert.deepEqual(actions, []);
});

test('cancel mid-download deletes the partial file and returns to available', async () => {
  const { updater, tmpDir, events } = make({}, { slow: true });
  await updater.check();
  const pending = updater.download();
  while (!events.some(e => e.status === 'downloading' && e.progress?.transferred > 0)) await new Promise(r => setTimeout(r, 5));
  await updater.cancel();
  const result = await pending;
  assert.equal(result.status, 'available');
  assert.deepEqual(fs.readdirSync(tmpDir), []);
});

test('cleanup removes only leftover installers', async () => {
  const { updater, tmpDir } = make();
  for (const name of ['SynthOS-0.3.0-win-x64.exe', 'SynthOS-0.3.1-mac-arm64.dmg.part', 'keep.txt']) fs.writeFileSync(path.join(tmpDir, name), 'x');
  await updater.cleanup();
  assert.deepEqual(fs.readdirSync(tmpDir), ['keep.txt']);
});
