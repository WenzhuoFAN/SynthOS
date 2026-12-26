'use strict';

// In-app update check / download / verify / install, driven by the live website files:
//   https://synthos.example.invalid/billing/plans.json             (desktopClient.version + downloads)
//   https://synthos.example.invalid/billing/desktop/SHA256SUMS.txt (sha256 per installer)
// Pure Node: Electron functions (openPath, spawnDetached, quit) are injected.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const DOWNLOAD_PATH = /^\/billing\/desktop\/SynthOS-[0-9A-Za-z.+-]+-(mac-arm64\.dmg|win-x64\.exe)$/;
const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseSemver(value) {
  const match = typeof value === 'string' ? SEMVER.exec(value.trim()) : null;
  if (!match) return null;
  return { core: match.slice(1, 4).map(Number), pre: match[4] ? match[4].split('.') : [] };
}

// Returns >0 when a is newer than b, <0 when older, 0 when equal; null if either is invalid.
function compareSemver(a, b) {
  const x = parseSemver(a), y = parseSemver(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i];
  if (!x.pre.length || !y.pre.length) return (y.pre.length ? 1 : 0) - (x.pre.length ? 1 : 0);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

function platformSuffix(platform, arch) {
  if (platform === 'darwin' && arch === 'arm64') return { key: 'macosArm', ext: 'mac-arm64.dmg', action: 'open' };
  if (platform === 'win32' && arch === 'x64') return { key: 'windows', ext: 'win-x64.exe', action: 'install' };
  return null;
}

// Only https://<baseUrl host>/billing/desktop/SynthOS-<ver>-mac-arm64.dmg|win-x64.exe for this platform.
function isAllowedDownloadUrl(raw, { baseUrl = 'https://synthos.example.invalid', platform = process.platform, arch = process.arch } = {}) {
  const target = platformSuffix(platform, arch);
  if (!target || typeof raw !== 'string' || !raw || /[\\\s%]/.test(raw)) return false;
  let url, base;
  try { url = new URL(raw, baseUrl); base = new URL(baseUrl); } catch { return false; }
  if (url.protocol !== 'https:' || base.protocol !== 'https:') return false;
  if (url.hostname !== base.hostname || url.port || url.username || url.password || url.search || url.hash) return false;
  if (url.href.includes('/../') || !DOWNLOAD_PATH.test(url.pathname)) return false;
  return url.pathname.endsWith('-' + target.ext);
}

function isHtml(response) {
  return /text\/html/i.test(response.headers.get('content-type') || '');
}

function parseSums(text) {
  const sums = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(\S+)\s*$/.exec(line.trim());
    if (match) sums.set(match[2], match[1].toLowerCase());
  }
  return sums;
}

async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function createUpdater({ currentVersion, platform = process.platform, arch = process.arch, baseUrl = 'https://synthos.example.invalid',
  fetchImpl = fetch, tmpDir = path.join(os.tmpdir(), 'synthos-desktop-updates'), openPath = async () => '',
  spawnDetached = () => {}, quit = () => {}, onChange = () => {}, timeoutMs = 15000, progressIntervalMs = 100 }) {
  const target = platformSuffix(platform, arch);
  let current = { status: 'idle', currentVersion, latestVersion: null, fileName: null, progress: null,
    action: null, error: null, checkedAt: null };
  let release = null;            // { url, fileName, version }
  let verified = null;           // { file, sha256 } of the ready installer
  let controller = null;
  let lastProgressAt = 0;

  const state = () => ({ ...current, progress: current.progress && { ...current.progress },
    error: current.error && { ...current.error } });
  function set(patch) { current = { ...current, ...patch }; onChange(state()); return state(); }
  const fail = message => set({ status: 'error', error: { message }, progress: null });

  async function get(url, { signal } = {}) {
    const timer = AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timer]) : timer,
      headers: { 'Cache-Control': 'no-cache' } });
    if (!response.ok) throw Object.assign(new Error('HTTP ' + response.status), { status: response.status });
    if (isHtml(response)) throw new Error('unexpected html');
    return response;
  }

  async function cleanup() {
    await fsp.mkdir(tmpDir, { recursive: true });
    for (const name of await fsp.readdir(tmpDir)) {
      if (/^SynthOS-.*\.(dmg|exe)(\.part)?$/.test(name)) await fsp.rm(path.join(tmpDir, name), { force: true });
    }
  }

  async function check({ silent = false } = {}) {
    if (['downloading', 'verifying'].includes(current.status)) return state();
    const before = current.status === 'error' ? 'idle' : current.status;
    set({ status: 'checking', error: null });
    try {
      if (!target) throw Object.assign(new Error('当前平台暂不支持应用内更新'), { userMessage: true });
      const plans = await (await get(new URL('/billing/plans.json', baseUrl))).json();
      const client = plans?.desktopClient || {};
      const latest = typeof client.version === 'string' ? client.version.trim() : '';
      const download = client.downloads?.[target.key];
      const order = compareSemver(latest, currentVersion);
      if (order === null || order <= 0 || !download) {
        release = null;
        return set({ status: 'up-to-date', latestVersion: latest || null, fileName: null, action: null, checkedAt: Date.now() });
      }
      if (!isAllowedDownloadUrl(download, { baseUrl, platform, arch })) {
        throw Object.assign(new Error('更新地址不在允许范围内'), { userMessage: true });
      }
      const url = new URL(download, baseUrl);
      release = { url: url.href, fileName: path.posix.basename(url.pathname), version: latest };
      verified = null;
      return set({ status: 'available', latestVersion: latest, fileName: release.fileName, action: null, checkedAt: Date.now() });
    } catch (error) {
      if (silent) return set({ status: before === 'checking' ? 'idle' : before });
      return fail(error.userMessage ? error.message : '无法连接更新服务器，请稍后重试');
    }
  }

  async function download() {
    if (!release || !['available', 'error'].includes(current.status)) return state();
    if (!isAllowedDownloadUrl(release.url, { baseUrl, platform, arch })) return fail('更新地址不在允许范围内');
    const finalPath = path.join(tmpDir, release.fileName);
    const partPath = finalPath + '.part';
    controller = new AbortController();
    const { signal } = controller;
    verified = null;
    set({ status: 'downloading', error: null, action: null, progress: { percent: 0, transferred: 0, total: 0 } });
    try {
      await cleanup();
      const response = await fetchImpl(release.url, { redirect: 'error', signal, headers: { 'Cache-Control': 'no-cache' } });
      if (!response.ok || isHtml(response) || !response.body) throw new Error('bad download response');
      const total = Number(response.headers.get('content-length')) || 0;
      const hash = createHash('sha256');
      const out = fs.createWriteStream(partPath, { mode: 0o600 });
      let transferred = 0;
      try {
        for await (const chunk of response.body) {
          if (signal.aborted) throw signal.reason;
          hash.update(chunk);
          transferred += chunk.length;
          if (!out.write(chunk)) await new Promise(resolve => out.once('drain', resolve));
          const now = Date.now();
          if (now - lastProgressAt >= progressIntervalMs) {
            lastProgressAt = now;
            set({ progress: { percent: total ? Math.min(100, Math.floor(transferred / total * 100)) : 0, transferred, total } });
          }
        }
      } finally {
        await new Promise(resolve => out.end(resolve));
      }
      if (total && transferred !== total) throw new Error('incomplete download');
      set({ status: 'verifying', progress: { percent: 100, transferred, total: total || transferred } });
      const sums = parseSums(await (await get(new URL('/billing/desktop/SHA256SUMS.txt', baseUrl), { signal })).text());
      const expected = sums.get(release.fileName);
      const actual = hash.digest('hex');
      if (!expected || expected !== actual) {
        await fsp.rm(partPath, { force: true });
        return fail('安装包校验失败，已删除，请重试');
      }
      await fsp.rename(partPath, finalPath);
      verified = { file: finalPath, sha256: expected };
      return set({ status: 'ready', action: target.action, error: null });
    } catch (error) {
      await fsp.rm(partPath, { force: true }).catch(() => {});
      if (signal.aborted) return set({ status: 'available', progress: null, error: null });
      return fail('下载更新失败，请检查网络后重试');
    } finally {
      controller = null;
    }
  }

  async function cancel() {
    if (controller && current.status === 'downloading') controller.abort(new Error('cancelled'));
    return state();
  }

  async function install() {
    if (current.status !== 'ready' || !verified) throw new Error('安装包尚未准备好');
    // Re-verify right before running: never launch a file that changed after verification.
    let actual = null;
    try { actual = await sha256File(verified.file); } catch { /* missing file */ }
    if (actual !== verified.sha256) {
      await fsp.rm(verified.file, { force: true }).catch(() => {});
      verified = null;
      fail('安装包校验失败，已删除，请重试');
      throw new Error('安装包校验失败，已删除，请重试');
    }
    if (target.action === 'install') {
      spawnDetached(verified.file, ['/S', '--force-run']);
      quit();
      return true;
    }
    const error = await openPath(verified.file);
    if (error) throw new Error('无法打开安装包');
    return true;
  }

  return { state, check, download, cancel, install, cleanup };
}

module.exports = { createUpdater, compareSemver, isAllowedDownloadUrl, parseSums };
