'use strict';

const $ = id => document.getElementById(id);

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function button(text, className, action) {
  const node = element('button', 'button ' + className, text);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function errorMessage(error, fallback = '操作失败，请重试。') {
  return typeof error?.message === 'string' ? error.message : typeof error === 'string' ? error : fallback;
}

function basename(filePath) {
  if (!filePath || typeof filePath !== 'string') return '';
  return filePath.split(/[\\/]/).filter(Boolean).at(-1) || filePath;
}

function formatVersionTag(version) {
  if (!version) return '';
  return 'v' + String(version).trim().replace(/^v/i, '');
}

function formatMegabytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '0.0 MB';
  return (value / (1024 * 1024)).toFixed(1) + ' MB';
}

function compareSemver(a, b) {
  if (!a || !b) return 0;
  const parse = v => String(v).trim().replace(/^v/i, '').split('-')[0].split('.').map(n => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

const ACTIVE_UPDATE_STATUSES = new Set(['available', 'downloading', 'verifying', 'ready']);

const PERMISSION_MODES = {
  ask: { chipLabel: '逐次审批', menuLabel: '每次改文件均审批' },
  auto: { chipLabel: '仅高危审批', menuLabel: '仅高危审批' },
  full: { chipLabel: '全自动放行', menuLabel: '全自动放行' }
};

function normalizePermissionMode(mode) {
  return ['ask', 'auto', 'full'].includes(mode) ? mode : 'ask';
}

// Render only completed replies as clickable text. Never create an anchor,
// evaluate HTML or follow links automatically when restoring the timeline.
function appendLinks(parent, text, openLink) {
  if (!openLink || !text.includes('https://')) {
    parent.append(document.createTextNode(text));
    return;
  }
  const links = /\[([^\]\n]{1,200})\]\((https:\/\/[^\s<>"'()\x60]+)\)|https:\/\/[^\s<>"'\x60，。；、（）]+/gu;
  let cursor = 0;
  for (const match of text.matchAll(links)) {
    const href = match[2] || match[0].replace(/[.,!?:;)\]}]+$/, '');
    let url;
    try { url = new URL(href); } catch { continue; }
    if (url.username || url.password || url.port || !url.hostname.includes('.') || href.length > 2048 ||
        /[\p{Cc}\p{Cf}\\]|[?&#](?:token|api_key|access_token|password)=/iu.test(href)) continue;
    if (match.index > cursor) parent.append(document.createTextNode(text.slice(cursor, match.index)));
    const label = match[1] ? match[1] + ' · ' + url.hostname : href;
    const link = button(label + ' ↗', 'message-link', () => openLink(href));
    link.title = url.href;
    parent.append(link);
    cursor = match.index + (match[2] ? match[0].length : href.length);
  }
  if (cursor < text.length) parent.append(document.createTextNode(text.slice(cursor)));
}

function appendInline(parent, text, openLink) {
  const pattern = /\*\*([^*\n]+)\*\*|`([^`\n]+)`/g;
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > cursor) appendLinks(parent, text.slice(cursor, match.index), openLink);
    parent.append(element(match[1] !== undefined ? 'strong' : 'code', '', match[1] ?? match[2]));
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) appendLinks(parent, text.slice(cursor), openLink);
}

function tableCells(line) {
  if (!line?.includes('|')) return [];
  const row = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  const cells = [];
  let cell = '', code = false;
  for (let i = 0; i < row.length; i++) {
    if (row[i] === '\\' && row[i + 1] === '|') { cell += '|'; i++; continue; }
    if (row[i] === '`') code = !code;
    if (!code && row[i] === '|') { cells.push(cell.trim()); cell = ''; }
    else cell += row[i];
  }
  cells.push(cell.trim());
  return cells;
}

function renderMarkdown(target, source, openLink, copyCode) {
  const fragment = document.createDocumentFragment();
  const lines = String(source || '').replace(/\r\n/g, '\n').split('\n');
  let paragraph = [];
  let list = null;
  let fence = null;
  let language = '';
  function flushParagraph() {
    if (!paragraph.length) return;
    const p = element('p');
    appendInline(p, paragraph.join('\n'), openLink);
    fragment.append(p);
    paragraph = [];
  }
  function flushList() {
    if (list) fragment.append(list);
    list = null;
  }
  function flushFence() {
    const pre = element('pre');
    const code = fence.join('\n');
    pre.append(element('code', '', code));
    if (copyCode) {
      const block = element('div', 'reply-code-block');
      const bar = element('div', 'reply-code-header');
      bar.append(element('span', '', language), button('复制代码', 'message-code-copy', () => copyCode(code)));
      block.append(bar, pre);
      fragment.append(block);
    } else fragment.append(pre);
    fence = null;
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      if (/^\s*```\s*$/.test(line)) flushFence();
      else fence.push(line);
      continue;
    }
    const start = line.match(/^\s*```\s*([\w.+#-]{0,32})/);
    if (start) {
      flushParagraph();
      flushList();
      language = start[1];
      fence = [];
      continue;
    }
    const heading = line.match(/^ {0,3}(#{1,6})\s+(.+)/);
    const quote = line.match(/^ {0,3}> ?(.*)$/);
    if (heading || quote) {
      flushParagraph();
      flushList();
      const block = element(heading ? 'h' + heading[1].length : 'blockquote');
      appendInline(block, heading ? heading[2] : quote[1], openLink);
      fragment.append(block);
      continue;
    }
    if (line.includes('|') && lines[i + 1]?.includes('|') && /^[\s:|-]+$/.test(lines[i + 1])) {
      const head = tableCells(line);
      const rule = tableCells(lines[i + 1]);
      if (head.length === rule.length && head.length && rule.every(value => /^:?-{3,}:?$/.test(value))) {
        flushParagraph();
        flushList();
        const frame = element('div', 'reply-table');
        const table = element('table');
        const row = (parent, cells, tag) => {
          const tr = element('tr');
          cells.forEach((text, col) => {
            const cell = element(tag);
            if (rule[col].endsWith(':')) cell.className = rule[col].startsWith(':') ? 'align-center' : 'align-end';
            if (tag === 'th') cell.scope = 'col';
            appendInline(cell, text, openLink);
            tr.append(cell);
          });
          parent.append(tr);
        };
        row(table.createTHead(), head, 'th');
        const body = table.createTBody();
        i++;
        while (i + 1 < lines.length) {
          const cells = tableCells(lines[i + 1]);
          if (cells.length !== head.length) break;
          row(body, cells, 'td');
          i++;
        }
        frame.append(table);
        fragment.append(frame);
        continue;
      }
    }
    const match = line.match(/^\s*(?:[-*+]|(\d{1,9})[.)])\s+(.*)$/);
    if (match) {
      flushParagraph();
      const type = match[1] ? 'ol' : 'ul';
      if (list && list.localName !== type) flushList();
      if (!list) {
        list = element(type);
        if (match[1]) list.start = Number(match[1]);
      }
      const li = element('li');
      appendInline(li, match[2], openLink);
      list.append(li);
    } else if (!line.trim()) {
      flushParagraph();
      flushList();
    } else {
      flushList();
      paragraph.push(line);
    }
  }
  if (fence) flushFence();
  flushParagraph();
  flushList();
  target.replaceChildren(fragment);
}

const STATUS_TEXT = { running: '运行中', inProgress: '运行中', completed: '完成', failed: '失败', declined: '已拒绝', interrupted: '已停止' };
function setStatusPill(pill, status) {
  pill.dataset.status = status === 'inProgress' ? 'running' : status;
  pill.textContent = STATUS_TEXT[status] || '等待中';
}

function changeKind(kind) {
  const raw = typeof kind === 'object' ? kind?.type : kind;
  if (raw === 'add' || raw === 'added' || raw === 'create') return { key: 'add', label: '新建' };
  if (raw === 'delete' || raw === 'deleted' || raw === 'remove') return { key: 'delete', label: '删除' };
  return { key: 'update', label: '修改' };
}

function renderDiff(diff) {
  if (!diff) return element('p', 'diff-empty', '暂无差异内容');
  const pre = element('pre', 'diff');
  const lines = String(diff).split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    let className = 'diff-line';
    if (/^(?:@@|\+\+\+|---|diff --git|index )/.test(line)) className += ' hunk';
    else if (line.startsWith('+')) className += ' add';
    else if (line.startsWith('-')) className += ' remove';
    pre.append(element('span', className, line || '\u00a0'));
  }
  return pre;
}

function renderChanges(target, changes, workspace) {
  const root = workspace && workspace.replaceAll('\\', '/').replace(/\/+$/, '') + '/';
  const open = new Map(Array.from(target.querySelectorAll('details.file-row'), row => [row.dataset.path, row.open]));
  const fragment = document.createDocumentFragment();
  for (const [index, change] of (changes || []).entries()) {
    const row = element('details', 'file-row');
    row.dataset.path = String(change.path || '');
    const summary = element('summary', 'file-summary');
    const kind = changeKind(change.kind);
    const badge = element('span', 'kind-pill', kind.label);
    badge.dataset.kind = kind.key;
    const full = String(change.path || '').replaceAll('\\', '/');
    const name = root && full.startsWith(root) ? full.slice(root.length) : change.path;
    const path = element('span', 'file-path', name || '未知文件');
    path.title = String(change.path || '');
    summary.append(badge, path);
    row.append(summary, renderDiff(change.diff));
    row.open = open.get(row.dataset.path) ?? (index === 0 && !!change.diff && String(change.diff).split('\n').length <= 12);
    fragment.append(row);
  }
  if (!fragment.childNodes.length) fragment.append(element('p', 'diff-empty', '正在获取文件改动…'));
  target.replaceChildren(fragment);
}

const TEMPLATES = {
  files: '把这个文件夹里的文件按类型分类到子文件夹，并生成一份清单 文件清单.md',
  tables: '把这个文件夹里的所有 Excel/CSV 表格汇总成一个 汇总.xlsx，并说明合并规则',
  rewrite: '把 <文件名> 改写得更正式、条理更清楚，另存为 <文件名>-改写版'
};

const PROJECTS_COLLAPSED_KEY = 'synthos.sidebar.projectsCollapsed';

function readStoredBool(key, fallback = false) {
  try {
    const value = window.localStorage?.getItem(key);
    if (value === '1') return true;
    if (value === '0') return false;
  } catch { /* ignore storage errors */ }
  return fallback;
}

function writeStoredBool(key, value) {
  try {
    window.localStorage?.setItem(key, value ? '1' : '0');
  } catch { /* ignore storage errors */ }
}

function loadApi() {
  const isDemo = (location.hash === '#demo' || location.hash === '#demo-login') && window.synthosDev === true;
  if (!isDemo) return Promise.resolve(window.synthos);
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'demo.js';
    script.onload = () => resolve(window.createSynthosDemo({ initialLoggedIn: location.hash !== '#demo-login' }));
    script.onerror = () => reject(new Error('演示模式加载失败'));
    document.head.append(script);
  });
}

async function initialize() {
  const api = await loadApi();
  if (!api) throw new Error('无法连接 SynthOS 桌面端');

  const timeline = $('timeline');
  const scroll = $('timeline-scroll');
  const prompt = $('prompt');
  const composer = $('composer');
  const modelSelect = $('model-select');
  const turns = new Map();
  const approvals = new Map();
  const undoButtons = new Set();

  let appInfo = {
    version: '',
    platform: api.platform || 'darwin',
    defaultWorkspaceRoot: '',
    theme: 'system'
  };
  let updateState = {
    status: 'idle',
    currentVersion: null,
    latestVersion: null,
    fileName: null,
    progress: null,
    action: null,
    error: null,
    checkedAt: null
  };
  let updateInFlight = false;
  let updateCallError = null;
  let macInstallOpened = false;
  let workState = {
    workspace: null, workspaceMode: 'default', workspaceLabel: '默认工作区',
    model: null, models: [], running: false, threadId: null, permissionMode: 'ask'
  };
  let projectsState = { projects: [], activePath: null };
  let projectsCollapsed = readStoredBool(PROJECTS_COLLAPSED_KEY, false);
  let pendingAttachments = [];
  let workspaceMenuOpen = false;
  let permissionMenuOpen = false;
  let permissionInFlight = false;
  let accountMenuOpen = false;
  let accountSubmenuOpen = false;
  let submenuCloseTimer = null;
  let settingsOpen = false;
  let settingsReturnFocus = null;
  let toastTimer = null;
  let dragDepth = 0;
  let authEpoch = 0;
  let statusRevision = 0;
  let accountModels = null;
  let loginAttempt = 0;
  let sendAttempt = 0;
  let loggedIn = false;
  let email = null;
  let loggedInKnown = false;
  let loginWaiting = false;
  let cancellingLogin = false;
  let loginUrl = null;
  let loginErrorAction = 'retry';
  let busy = false;
  let sending = false;
  let stopping = false;
  let loggingOut = false;
  let pendingTurn = null;
  let lastTurn = null;
  let currentTurnId = null;
  let scrollFrame = null;

  const isMac = () => (appInfo.platform || api.platform) === 'darwin';
  const revealLabel = () => (isMac() ? '在访达中显示' : '在资源管理器中显示');
  const newThreadShortcut = () => (isMac() ? '⌘N' : 'Ctrl+N');
  const settingsShortcut = () => (isMac() ? '⌘,' : 'Ctrl+.');
  const versionText = () => {
    const ver = appInfo.version || updateState.currentVersion;
    return ver ? 'SynthOS Desktop ' + formatVersionTag(ver) : 'SynthOS Desktop';
  };


  let threads = [], repo = { git: false }, replaying = false;
  const collapsed = new Set(), drafts = new Map();
  const tabs = createThreadTabs();
  const menu = createMenu(showToast);
  const legacyHistory = setupHistory({ api, showToast });
  const terminal = setupTerminal({ api, state: () => workState, showToast, changed: () => {
    void refreshRepo(); void review.refresh();
  } });
  const completions = setupCompletions({ api, prompt, state: () => workState,
    attach: addImportedFiles, skills: () => library.shortcuts() });
  const review = setupReview({ api, state: () => workState, showToast, branchChanged: displayBranch,
    sendComment: async text => {
      if (workState.running || busy || sending || prompt.value || pendingAttachments.length) {
        prompt.value = [prompt.value, text].filter(Boolean).join('\n\n');
        renderControls();
        prompt.focus();
        showToast('批注已放入输入框');
      } else { prompt.value = text; await send(); }
    },
    restored: turnId => {
      const undo = turns.get(turnId)?.undoButton;
      if (undo) { undo.disabled = true; undo.dataset.done = 'true'; undo.textContent = '已撤销'; }
    }
  });

  const research = setupResearch({ api, state: () => workState, attachments: () => pendingAttachments.map(item => item.relativePath), showToast });
  const webHistory = setupWebHistory({ api, showToast, openPage: id => library.openWeb(id) });
  const library = setupLibrary({ api, research, webHistory, state: () => workState, projects: () => projectsState.projects,
    showToast, navigate, review, closeMenus: closeAllMenus });
  const suggestedResearch = () => !workState.textOnly && researchIntent(prompt.value, pendingAttachments.map(file => file.relativePath));
  $('research-suggestion').onclick = () => {
    const suggestion = suggestedResearch();
    if (suggestion) library.openResearch(suggestion);
  };
  const preferences = setupPreferences({ api, applyInfo: applyAppInfo, info: () => appInfo,
    state: () => workState, showToast, openWebsite: openWebsitePath });

  function displayBranch(info) {
    repo = info;
    const mode = $('float-menu').querySelector('[data-mode="worktree"]');
    if (mode) mode.disabled = !info.git || !workState.project;
    $('branch').hidden = !info.git;
    $('branch-name').textContent = info.branch || '';
    $('branch').title = info.branch || '';
  }

  async function refreshRepo() {
    const id = workState.localId;
    if (!id || !api.repoInfo) return;
    try {
      const result = await api.repoInfo(id);
      if (id === workState.localId) displayBranch(result);
    } catch { if (id === workState.localId) displayBranch({ git: false }); }
  }

  function applyHeading() {
    const title = threads.find(t => t.id === workState.localId)?.title || workState.title || '新对话';
    $('thread-title').textContent = title;
    $('thread-title').title = title;
    $('mode-label').textContent = workState.worktree ? 'Worktree' : '本地';
    $('environment-label').textContent = workState.worktree ? 'Worktree' : '本地目录';
    for (const id of ['environment', 'mode-button']) {
      $(id).firstElementChild.replaceChildren(icon(workState.worktree ? 'branch' : 'monitor'));
    }
  }

  async function navigate(call, newTab = false) {
    if (busy || !loggedIn) return;
    library.close();
    const epoch = authEpoch;
    busy = true;
    renderControls();
    try {
      const state = await call();
      if (epoch !== authEpoch) return;
      if (!state?.localId && (state?.workspace !== workState.workspace || state?.threadId !== workState.threadId)) {
        clearTimeline(); clearAttachments(); prompt.value = '';
      }
      if (state) applyWorkState(state, newTab);
      void refreshProjects(epoch);
    } catch (error) { if (epoch === authEpoch) showToast(errorMessage(error)); }
    finally {
      if (epoch === authEpoch) { busy = false; renderControls(); prompt.focus(); }
    }
  }

  function openModes(anchor) {
    closeAllMenus();
    const project = workState.project;
    const local = !workState.worktree;
    menu.show(anchor, [
      { label: '本地目录', icon: 'monitor', checked: local, data: { mode: 'local' },
        run: () => !local && navigate(() => api.selectProject(project)) },
      { label: '新建 Git Worktree', icon: 'branch', disabled: !repo.git || !project, data: { mode: 'worktree' },
        run: () => navigate(() => api.createThread({ project, mode: 'worktree' })) }
    ]);
  }


  function menuItems(options, run) {
    return options.map(item => item && { ...item, data: { action: item.id }, run: () => run(item.id) });
  }

  function projectActions(anchor, path, missing, point) {
    closeAllMenus();
    const running = threads.some(t => t.project === path && (t.running || t.terminal));
    const git = projectsState.projects.find(p => p.path === path)?.git;
    const options = projectMenu({ path, missing, git, running }, appInfo);
    menu.show(anchor, menuItems(options, async action => {
      if (action === 'new' || action === 'worktree') {
        const mode = action === 'new' ? 'local' : 'worktree';
        return navigate(() => api.createThread({ project: path, mode }));
      }
      if (action === 'remove') {
        if (await askUser('从列表移除项目？', { detail: '文件和对话记录都会保留，重新添加目录即可恢复。', action: '移除' })) {
          await removeProjectByPath(path);
        }
        return;
      }
      await api.openIn(action, path);
    }), point);
  }

  function threadActions(anchor, item, point) {
    closeAllMenus();
    const running = item.running || item.terminal;
    menu.show(anchor, menuItems(threadMenu({ ...item, running }), async action => {
      if (action === 'open-tab') return navigate(() => api.selectThread(item.id), true);
      if (action.startsWith('copy-')) {
        const text = await api.threadAction(item.id, action);
        await navigator.clipboard.writeText(text);
        showToast(action === 'copy-id' ? '线程 ID 已复制' : '摘要已复制');
        return;
      }
      let value;
      if (action === 'rename') {
        value = await askUser('重命名对话', { value: item.title, max: 80, action: '保存' });
        if (!value) return;
      }
      if (action === 'delete') {
        if (!await askUser('删除此对话？', { detail: '仅删除本机记录。已同步的网页副本、项目和 Worktree 文件会保留。',
          danger: true, action: running ? '继续' : '删除' })) return;
        if (running && !await askUser('此对话仍在运行', { detail: '终止正在运行的任务和命令后将永久删除记录。',
          danger: true, action: '停止并删除' })) return;
        value = { stop: running };
      }
      const result = await api.threadAction(item.id, action, value);
      applyWorkState(result);
      if (action === 'delete') { drafts.delete(item.id); terminal.remove(item.id); }
    }), point);
  }

  $('sidebar-toggle').onclick = () => {
    if (review.open() && matchMedia('(max-width: 1110px)').matches) {
      review.toggle(false);
      $('workbench').classList.remove('no-sidebar');
    } else $('workbench').classList.toggle('no-sidebar');
  };
  $('project-add').onclick = () => chooseWorkspace();
  $('empty-project').onclick = event => { event.stopPropagation(); setWorkspaceMenu(!workspaceMenuOpen); };
  $('open-default').onclick = async () => {
    const target = appInfo.prefs?.defaultOpen || 'auto';
    try { await api.openIn(target === 'auto' ? appInfo.editors?.[0]?.id || 'folder' : target); }
    catch (error) { showToast(errorMessage(error)); }
  };
  $('open-menu').onclick = e => { closeAllMenus(); menu.show(e.currentTarget, menuItems(openMenu(appInfo), action => api.openIn(action))); };
  $('mode-button').onclick = $('environment').onclick = e => openModes(e.currentTarget);
  $('effort').onchange = async e => {
    const id = workState.localId;
    try {
      const next = await api.setEffort(e.target.value, id);
      if (workState.localId === id) applyWorkState(next);
    } catch (error) { showToast(errorMessage(error)); $('effort').value = workState.effort; }
  };
  fillIcons();

  function announce(message) { $('live-status').textContent = message; }

  function showToast(message, durationMs = 3000) {
    const node = $('app-toast');
    if (toastTimer) clearTimeout(toastTimer);
    node.textContent = message;
    node.hidden = false;
    announce(message);
    toastTimer = setTimeout(() => {
      toastTimer = null;
      node.hidden = true;
    }, durationMs);
  }

  function applyPlatformLabels() {
    document.documentElement.dataset.platform = appInfo.platform;
    $('new-thread-shortcut').textContent = newThreadShortcut();
    $('menu-settings-shortcut').textContent = settingsShortcut();
    $('menu-open-workspace').textContent = revealLabel() + ' ↗';
    $('terminal-toggle').title = '切换终端  ' + (isMac() ? '⌘J' : 'Ctrl+J');
  }

  function applyThemePreference(theme) {
    const valid = ['system', 'light', 'dark'].includes(theme) ? theme : 'system';
    if (valid === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = valid;
    for (const option of $('theme-segmented').querySelectorAll('[data-theme-value]')) {
      option.setAttribute('aria-checked', option.dataset.themeValue === valid ? 'true' : 'false');
    }
  }

  function applyAppInfo(info) {
    if (!info || typeof info !== 'object') return;
    appInfo = {
      ...appInfo,
      ...info,
      platform: info.platform || appInfo.platform || api.platform || 'darwin',
      theme: ['system', 'light', 'dark'].includes(info.theme) ? info.theme : appInfo.theme
    };
    applyPlatformLabels();
    applyThemePreference(appInfo.theme);
    $('settings-workspace-root').textContent = appInfo.defaultWorkspaceRoot || '—';
    $('settings-workspace-root').title = appInfo.defaultWorkspaceRoot || '';
    $('settings-version').textContent = versionText();
    preferences.apply(appInfo);
  }

  async function refreshAppInfo() {
    if (typeof api.getAppInfo !== 'function') {
      applyAppInfo(appInfo);
      return;
    }
    try {
      const info = await api.getAppInfo();
      applyAppInfo(info);
    } catch {
      applyAppInfo(appInfo);
    }
  }

  function shouldRetryDownload() {
    const current = updateState.currentVersion || appInfo.version;
    return Boolean(updateState.latestVersion && (!current || compareSemver(updateState.latestVersion, current) > 0));
  }

  function renderUpdateUI() {
    const status = updateState.status || 'idle';
    const hasUpdate = ACTIVE_UPDATE_STATUSES.has(status);
    $('avatar-update-dot').hidden = !hasUpdate;
    $('menu-update').hidden = !hasUpdate;
    $('menu-update-label').textContent = updateState.latestVersion
      ? '更新至 ' + formatVersionTag(updateState.latestVersion)
      : '更新至新版本';

    $('settings-version').textContent = versionText();

    const checkBtn = $('update-check-btn');
    const area = $('update-status-area');
    const progressTrack = $('update-progress-track');
    const progressFill = $('update-progress-fill');
    const statusText = $('update-status-text');
    const downloadBtn = $('update-download-btn');
    const cancelBtn = $('update-cancel-btn');
    const installBtn = $('update-install-btn');
    const retryBtn = $('update-retry-btn');
    const macHint = $('update-mac-hint');

    checkBtn.disabled = typeof api.checkForUpdates !== 'function' ||
      updateInFlight || status === 'checking' || status === 'downloading' || status === 'verifying';

    progressTrack.hidden = true;
    progressFill.classList.remove('is-indeterminate');
    progressFill.style.width = '0%';
    statusText.classList.remove('is-error');
    downloadBtn.hidden = true;
    cancelBtn.hidden = true;
    installBtn.hidden = true;
    retryBtn.hidden = true;
    macHint.hidden = true;

    if (status === 'idle' && !updateCallError) {
      area.hidden = true;
      return;
    }
    area.hidden = false;

    const isOpenAction = updateState.action === 'open' || (!updateState.action && isMac());
    installBtn.textContent = isOpenAction ? '打开安装包' : '立即安装并重启';

    if (updateCallError) {
      statusText.classList.add('is-error');
      statusText.textContent = updateCallError;
      if (status === 'ready') {
        installBtn.hidden = false;
        installBtn.disabled = updateInFlight || typeof api.installUpdate !== 'function';
      } else if (status === 'available') {
        downloadBtn.hidden = false;
        downloadBtn.disabled = updateInFlight || typeof api.downloadUpdate !== 'function';
      } else if (status === 'downloading') {
        cancelBtn.hidden = false;
        cancelBtn.disabled = updateInFlight || typeof api.cancelUpdate !== 'function';
      } else {
        retryBtn.hidden = false;
        retryBtn.disabled = updateInFlight || (shouldRetryDownload()
          ? typeof api.downloadUpdate !== 'function'
          : typeof api.checkForUpdates !== 'function');
      }
      return;
    }

    switch (status) {
      case 'checking':
        statusText.textContent = '正在检查更新…';
        break;
      case 'up-to-date':
        statusText.textContent = '已是最新版本';
        break;
      case 'available':
        statusText.textContent = updateState.latestVersion
          ? '发现新版本 ' + formatVersionTag(updateState.latestVersion)
          : '发现新版本';
        downloadBtn.hidden = false;
        downloadBtn.disabled = updateInFlight || typeof api.downloadUpdate !== 'function';
        break;
      case 'downloading': {
        progressTrack.hidden = false;
        const prog = updateState.progress || {};
        const transferred = Number.isFinite(prog.transferred) ? prog.transferred : 0;
        const hasTotal = Number.isFinite(prog.total) && prog.total > 0;
        if (hasTotal) {
          const rawPct = Number.isFinite(prog.percent) ? prog.percent : (transferred / prog.total) * 100;
          const pct = Math.max(0, Math.min(100, Math.round(rawPct)));
          progressFill.style.width = pct + '%';
          statusText.textContent = pct + '% · ' + formatMegabytes(transferred) + ' / ' + formatMegabytes(prog.total);
        } else {
          progressFill.classList.add('is-indeterminate');
          progressFill.style.width = '';
          statusText.textContent = formatMegabytes(transferred);
        }
        cancelBtn.hidden = false;
        cancelBtn.disabled = updateInFlight || typeof api.cancelUpdate !== 'function';
        break;
      }
      case 'verifying':
        statusText.textContent = '正在校验安装包…';
        break;
      case 'ready':
        statusText.textContent = updateState.latestVersion
          ? '新版本 ' + formatVersionTag(updateState.latestVersion) + ' 已就绪'
          : '更新已就绪';
        installBtn.hidden = false;
        installBtn.disabled = updateInFlight || typeof api.installUpdate !== 'function';
        macHint.hidden = !(isOpenAction && macInstallOpened);
        break;
      case 'error':
        statusText.classList.add('is-error');
        statusText.textContent = updateState.error?.message || '更新失败，请重试。';
        retryBtn.hidden = false;
        retryBtn.disabled = updateInFlight || (shouldRetryDownload()
          ? typeof api.downloadUpdate !== 'function'
          : typeof api.checkForUpdates !== 'function');
        break;
    }
  }

  function applyUpdateState(next) {
    if (!next || typeof next !== 'object') return;
    if (next.status !== 'ready') macInstallOpened = false;
    updateCallError = null;
    updateState = {
      ...updateState,
      status: typeof next.status === 'string' ? next.status : updateState.status,
      currentVersion: next.currentVersion !== undefined ? next.currentVersion : updateState.currentVersion,
      latestVersion: next.latestVersion !== undefined ? next.latestVersion : updateState.latestVersion,
      fileName: next.fileName !== undefined ? next.fileName : updateState.fileName,
      progress: next.progress !== undefined ? next.progress : updateState.progress,
      action: next.action !== undefined ? next.action : updateState.action,
      error: next.error !== undefined ? next.error : updateState.error,
      checkedAt: next.checkedAt !== undefined ? next.checkedAt : updateState.checkedAt
    };
    renderUpdateUI();
  }

  async function refreshUpdateState() {
    if (typeof api.getUpdateState !== 'function') {
      renderUpdateUI();
      return;
    }
    try {
      const state = await api.getUpdateState();
      if (state) applyUpdateState(state);
    } catch {
      renderUpdateUI();
    }
  }

  async function runUpdateAction(methodName, fallbackError, onSuccess) {
    if (updateInFlight) return;
    const fn = api[methodName];
    if (typeof fn !== 'function') {
      updateCallError = '当前版本暂不支持应用内更新';
      renderUpdateUI();
      return;
    }
    updateInFlight = true;
    updateCallError = null;
    renderUpdateUI();
    try {
      const result = await fn();
      if (result && typeof result === 'object' && typeof result.status === 'string') {
        applyUpdateState(result);
      }
      if (onSuccess) onSuccess(result);
    } catch (error) {
      updateCallError = errorMessage(error, fallbackError);
    } finally {
      updateInFlight = false;
      renderUpdateUI();
    }
  }

  function nearBottom() {
    return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 100;
  }

  function followScroll(force = false) {
    if (!force && !nearBottom()) return;
    if (scrollFrame !== null) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = null;
      scroll.scrollTop = scroll.scrollHeight;
    });
  }

  function mutateTimeline(action, force = false) {
    const follow = force || nearBottom();
    action();
    $('empty-state').hidden = timeline.childNodes.length > 0;
    if (follow) followScroll(true);
  }

  function clearTimeline() {
    for (const turn of turns.values()) {
      for (const item of turn.items.values()) if (item.frame) cancelAnimationFrame(item.frame);
    }
    turns.clear();
    approvals.clear();
    undoButtons.clear();
    pendingTurn = null;
    lastTurn = null;
    currentTurnId = null;
    timeline.replaceChildren();
    $('empty-state').hidden = false;
    scroll.scrollTop = 0;
  }

  function makeTurn() {
    const turn = { node: element('section', 'turn'), items: new Map(), retries: [], usage: null, completed: false, user: null };
    timeline.append(turn.node);
    lastTurn = turn;
    return turn;
  }

  function getTurn(turnId) {
    if (!turnId) return lastTurn || makeTurn();
    let turn = turns.get(turnId);
    if (!turn) {
      turn = makeTurn();
      turns.set(turnId, turn);
    }
    return turn;
  }

  function addUser(turn, text, attachments = []) {
    if (turn.user) return;
    const row = element('div', 'user-row');
    const bubble = element('div', 'user-bubble');
    if (Array.isArray(attachments) && attachments.length) {
      const list = element('div', 'user-attachments');
      for (const rel of attachments) {
        const tag = element('span', 'user-attachment-tag', rel);
        tag.title = rel;
        list.append(tag);
      }
      bubble.append(list);
    }
    if (text) bubble.append(document.createTextNode(text));
    row.append(element('span', 'user-label', '你'), bubble);
    turn.node.prepend(row);
    turn.user = row;
  }

  function itemFor(turn, type, itemId, create) {
    const key = type + ':' + String(itemId);
    let item = turn.items.get(key);
    if (!item) {
      item = create();
      turn.items.set(key, item);
      turn.node.append(item.node);
    }
    return item;
  }

  function createAgent() {
    const node = element('article', 'agent-row');
    const avatar = element('img', 'brand-mark agent-avatar');
    avatar.src = 'logo.svg';
    avatar.alt = '';
    avatar.setAttribute('aria-hidden', 'true');
    const body = element('div');
    body.append(element('div', 'agent-label', 'SynthOS'));
    const content = element('div', 'agent-text');
    body.append(content);
    node.append(avatar, body);
    return { node, content, text: '', frame: null };
  }

  async function copyReply(text, message) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(message, 1500);
    } catch { showToast('无法写入剪贴板，请手动复制'); }
  }

  function agentMessage(turn, event, complete) {
    const item = itemFor(turn, 'agent', event.itemId, createAgent);
    if (complete) {
      if (item.frame !== null) cancelAnimationFrame(item.frame);
      item.frame = null;
      item.text = String(event.text ?? item.text);
      const localId = workState.localId;
      renderMarkdown(item.content, item.text, api.openMessageLink && (async href => {
        try {
          const opened = await api.openMessageLink({ localId, turnId: event.turnId, itemId: event.itemId, href });
          if (opened) showToast('已交给系统默认浏览器打开');
        } catch (error) { showToast(errorMessage(error)); }
      }), code => copyReply(code, '代码已复制'));
      if (item.text && !item.copy) {
        item.copy = button('复制回复', 'message-answer-copy', () => copyReply(item.text, '回复已复制'));
        item.content.after(item.copy);
      }
    } else {
      item.text += String(event.delta ?? '');
      if (item.frame === null) item.frame = requestAnimationFrame(() => {
        item.frame = null;
        const follow = nearBottom();
        renderMarkdown(item.content, item.text);
        if (follow) followScroll(true);
      });
    }
  }

  function createCommand() {
    const node = element('details', 'activity-card command-card');
    const head = element('summary', 'card-head');
    const title = element('div', 'card-title');
    title.append(element('span', 'terminal-icon', '>_'), element('span', '', '终端命令'));
    const meta = element('div', 'card-meta');
    const exit = element('span');
    exit.hidden = true;
    const pill = element('span', 'status-pill');
    setStatusPill(pill, 'running');
    meta.append(exit, pill);
    head.append(title, meta);
    const command = element('pre', 'command-line', '等待命令…');
    const cwd = element('div', 'command-cwd');
    cwd.hidden = true;
    const details = element('details', 'output-details');
    details.hidden = true;
    details.open = true;
    const summary = element('summary', '', '命令输出');
    const output = element('pre', 'command-output');
    const outputText = document.createTextNode('');
    output.append(outputText);
    details.append(summary, output);
    node.append(head, command, cwd, details);
    return { node, command, cwd, pill, exit, details, summary, output, outputText, outputLength: 0, lines: 1, autoCollapsed: false };
  }

  function commandEvent(turn, event) {
    const item = itemFor(turn, 'command', event.itemId, createCommand);
    if (event.command !== undefined) {
      item.command.textContent = event.command;
      const label = /\b(rg|grep|find|Select-String)\b/i.test(event.command) ? '搜索' :
        /\b(cat|head|tail|Get-Content|sed)\b/i.test(event.command) ? '读取' : '运行';
      item.node.querySelector('.card-title span:last-child').textContent = label + ' ' + event.command;
    }
    if (event.cwd) {
      item.cwd.hidden = false;
      item.cwd.textContent = '工作目录 · ' + event.cwd;
      item.cwd.title = event.cwd;
    }
    setStatusPill(item.pill, event.status);
    item.exit.hidden = event.exitCode === undefined || event.exitCode === null;
    if (!item.exit.hidden) item.exit.textContent = '退出码 ' + event.exitCode;
  }

  function commandOutput(turn, event) {
    const item = itemFor(turn, 'command', event.itemId, createCommand);
    const delta = String(event.delta ?? '');
    if (!delta) return;
    const atEnd = item.output.scrollHeight - item.output.scrollTop - item.output.clientHeight < 24;
    item.details.hidden = false;
    item.outputText.appendData(delta);
    item.outputLength += delta.length;
    item.lines += (delta.match(/\n/g) || []).length;
    if (!item.autoCollapsed && (item.lines > 8 || item.outputLength > 1100)) {
      item.autoCollapsed = true;
      item.details.open = false;
    }
    item.summary.textContent = '命令输出 · ' + item.lines + ' 行';
    if (atEnd && item.details.open) item.output.scrollTop = item.output.scrollHeight;
  }

  function createFileCard() {
    const node = element('details', 'activity-card file-card');
    const head = element('summary', 'card-head');
    const title = element('div', 'card-title', '文件改动');
    const meta = element('div', 'card-meta');
    const count = element('span');
    const pill = element('span', 'status-pill');
    setStatusPill(pill, 'running');
    meta.append(count, pill);
    head.append(title, meta);
    const files = element('div', 'file-list');
    node.append(head, files);
    return { node, count, pill, files };
  }

  function fileEvent(turn, event) {
    const item = itemFor(turn, 'file', event.itemId, createFileCard);
    item.count.textContent = (event.changes?.length || 0) + ' 个文件';
    setStatusPill(item.pill, event.status);
    renderChanges(item.files, event.changes, workState.workspace);
  }

  function createApproval(turn, event) {
    if (approvals.has(event.requestId) && !approvals.get(event.requestId).resolved) return;
    const node = element('article', 'approval-card' + (event.danger ? ' high-risk' : ''));
    const heading = element('div', 'approval-heading');
    heading.append(element('h3', '', '需要你的确认'));
    if (event.danger) heading.append(element('span', 'risk-badge', '⚠ 高风险操作'));
    node.append(heading);
    if (event.kind === 'browser') {
      node.append(element('p', 'approval-reason', '用系统默认浏览器打开以下网址？'),
        element('pre', 'command-line browser-url', event.url));
    } else if (event.kind === 'command') {
      node.append(element('pre', 'command-line', event.command || '终端命令'));
      if (event.cwd) {
        const cwd = element('div', 'approval-cwd', '工作目录 · ' + event.cwd);
        cwd.title = event.cwd;
        node.append(cwd);
      }
    } else {
      const files = element('div', 'approval-files');
      renderChanges(files, event.changes, workState.workspace);
      node.append(files);
    }
    if (event.reason) node.append(element('p', 'approval-reason', event.reason));
    const footer = element('div', 'approval-footer');
    if (event.kind === 'command') footer.append(element('p', 'approval-note', '请核对命令与目录。工作区外的操作无法撤销。'));
    const actions = element('div', 'approval-actions');
    const result = element('span', 'approval-result');
    result.hidden = true;
    const error = element('p', 'approval-error');
    error.hidden = true;
    const approval = { requestId: event.requestId, turn, node, result, error, decision: null, resolved: false, pending: false };
    async function decide(decision) {
      if (approval.pending || approval.resolved) return;
      approval.pending = true;
      approval.decision = decision;
      accept.disabled = decline.disabled = true;
      error.hidden = true;
      result.hidden = false;
      result.textContent = '正在提交…';
      try {
        await api.approve({ requestId: event.requestId, decision, localId: workState.localId });
        if (!approval.resolved) result.textContent = decision === 'accept' ? '已允许，等待执行' : '已拒绝，等待确认';
      } catch (err) {
        if (!approval.resolved) {
          approval.pending = false;
          approval.decision = null;
          accept.disabled = decline.disabled = false;
          result.hidden = true;
          error.hidden = false;
          error.textContent = errorMessage(err, '审批提交失败，请重试。');
        }
      }
    }
    const accept = button('允许', 'primary small', () => void decide('accept'));
    const decline = button('拒绝', 'secondary small', () => void decide('decline'));
    approval.accept = accept;
    approval.decline = decline;
    actions.append(result, decline, accept);
    footer.append(actions);
    node.append(footer, error);
    approvals.set(event.requestId, approval);
    turn.node.append(node);
    announce(event.danger ? '需要确认高风险操作' : '需要确认任务操作');
  }

  function resolveApproval(requestId) {
    const approval = approvals.get(requestId);
    if (!approval) return;
    approval.resolved = true;
    approval.accept.disabled = approval.decline.disabled = true;
    approval.result.hidden = false;
    approval.result.textContent = approval.decision === 'accept' ? '已允许' : approval.decision === 'decline' ? '已拒绝' : '已结束';
    approval.error.hidden = true;
    announce('审批已结束');
  }

  function addError(turn, event) {
    const node = element('div', 'timeline-error');
    node.append(element('span', 'error-icon', '！'));
    const text = element('div', '', event.message || '任务执行失败，请重试。');
    if (event.retrying) {
      const retry = element('span', 'retrying', '正在重试…');
      turn.retries.push(retry);
      text.append(retry);
    }
    if (event.code === 'INSUFFICIENT_BALANCE') {
      const link = button('打开 SynthOS 网页版', 'link-button', async () => {
        try { await api.openWebsite('/?settings=billing'); }
        catch (error) { localError(error); }
      });
      text.append(document.createTextNode(' '), link);
    }
    if (event.localAction === 'browser' && event.code === 'BROWSER_OPEN_FAILED' && /^https?:\/\//.test(event.url)) {
      const copy = button('复制网址', 'link-button', async () => {
        try {
          await navigator.clipboard.writeText(event.url);
          showToast('网址已复制');
        } catch { showToast('无法写入剪贴板，请手动复制网址'); }
      });
      copy.title = event.url;
      text.append(document.createTextNode(' '), copy);
    }
    node.append(text);
    turn.node.append(node);
    announce(text.textContent);
  }

  function localError(error) {
    mutateTimeline(() => addError(getTurn(), { message: errorMessage(error) }));
  }

  function showUsage(turn, event) {
    turn.usage = event;
    if (turn.completed || turn.usageNode) renderUsage(turn);
  }

  function renderUsage(turn) {
    if (!turn.usage) return;
    if (!turn.usageNode) {
      turn.usageNode = element('div', 'turn-usage');
      if (turn.summaryNode) turn.node.insertBefore(turn.usageNode, turn.summaryNode);
      else turn.node.append(turn.usageNode);
    }
    const format = value => Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString('zh-CN') : '—';
    const { inputTokens, outputTokens, cachedInputTokens, reasoningOutputTokens } = turn.usage;
    const line = turn.usageNode;
    line.replaceChildren(element('span', '', '输入'), ' ' + format(inputTokens));
    if (cachedInputTokens > 0 && cachedInputTokens <= inputTokens) line.append(' (', element('span', '', '含缓存'), ' ' + format(cachedInputTokens) + ')');
    line.append(' / ', element('span', '', '输出'), ' ' + format(outputTokens));
    if (reasoningOutputTokens > 0 && reasoningOutputTokens <= outputTokens) line.append(' (', element('span', '', '含推理'), ' ' + format(reasoningOutputTokens) + ')');
    line.append(' tokens');
  }

  function summarize(turn, event) {
    if (turn.completed) return;
    turn.completed = true;
    for (const pill of turn.node.querySelectorAll('[data-status="running"]')) setStatusPill(pill, event.status);
    for (const retry of turn.retries) retry.textContent = '重试已结束';
    for (const approval of approvals.values()) if (approval.turn === turn && !approval.resolved) resolveApproval(approval.requestId);
    renderUsage(turn);
    if (workState.textOnly) {
      if (event.status !== 'completed') turn.node.append(element('div', 'turn-summary',
        event.status === 'interrupted' ? '已停止生成' : '回复失败'));
      return;
    }
    const counts = {};
    for (const kind of ['added', 'modified', 'deleted']) {
      const value = event.changed?.[kind];
      counts[kind] = Array.isArray(value) ? value.length : Number.isFinite(value) ? value : 0;
    }
    const total = counts.added + counts.modified + counts.deleted;
    const summary = element('div', 'turn-summary');
    turn.summaryNode = summary;
    const text = element('div', 'summary-text');
    const completed = event.localAction === 'browser' ? '已发送打开请求' : '任务完成';
    text.append(element('strong', '', event.status === 'completed' ? completed : event.status === 'interrupted' ? '任务已停止' : '任务失败'));
    if (total || event.undoable) text.append(element('span', '', '新增 ' + counts.added + ' · 修改 ' + counts.modified + ' · 删除 ' + counts.deleted));
    summary.append(text);
    const actions = element('div', 'summary-actions');
    const createdOrModified = [
      ...(Array.isArray(event.changed?.added) ? event.changed.added : []),
      ...(Array.isArray(event.changed?.modified) ? event.changed.modified : [])
    ].filter(entry => typeof entry === 'string' && entry.length > 0);
    const primaryFile = createdOrModified.find(entry => !entry.endsWith('/')) || null;
    if (createdOrModified.length > 0 && (api.revealFile || api.openWorkspace)) {
      const reveal = button(revealLabel() + ' ↗', 'secondary small', async () => {
        try {
          if (api.revealFile && primaryFile) {
            try { await api.revealFile(primaryFile); }
            catch { await api.openWorkspace(); }
          } else {
            await api.openWorkspace();
          }
        } catch (err) {
          if (loggedIn) localError(err);
        }
      });
      actions.append(reveal);
    }
    let undoResultNode = null;
    if (event.undoable && total) {
      const result = element('div', 'undo-result');
      result.hidden = true;
      undoResultNode = result;
      const undo = button('撤销本次修改', 'secondary small', async () => {
        if (busy || workState.running || sending || undo.dataset.done === 'true') return;
        const epoch = authEpoch;
        busy = true;
        renderControls();
        result.hidden = false;
        result.className = 'undo-result';
        result.textContent = '正在恢复快照…';
        try {
          const response = await api.undo(event.turnId, workState.localId);
          if (epoch !== authEpoch) return;
          if (response.conflicts?.length) {
            result.className = 'undo-result conflict';
            result.textContent = '任务结束后这些文件发生了变化，暂未撤销：';
            const list = element('ul');
            for (const conflict of response.conflicts) list.append(element('li', '', conflict));
            result.append(list);
          } else if (response.restored === true || Number(response.restored) > 0) {
            result.className = 'undo-result success';
            result.textContent = '已恢复 ' + (typeof response.restored === 'number' ? response.restored : total) + ' 项修改。';
            undo.dataset.done = 'true';
            undo.textContent = '已撤销';
            void review.refresh();
          } else {
            result.className = 'undo-result conflict';
            result.textContent = '未能恢复文件，请重试。';
          }
        } catch (err) {
          if (epoch !== authEpoch) return;
          result.className = 'undo-result conflict';
          result.textContent = errorMessage(err, '撤销失败，请重试。');
        } finally {
          if (epoch === authEpoch) {
            busy = false;
            renderControls();
            announce(result.textContent);
            followScroll();
          }
        }
      });
      turn.undoButton = undo;
      undoButtons.add(undo);
      actions.append(undo);
    }
    if (event.git && total) actions.append(button('审查变更', 'secondary small turn-review', () => {
      $('scope').value = 'last'; review.toggle(true);
    }));
    if (event.expired) actions.append(element('span', '', '快照已过期'));
    if (event.undone) actions.append(element('span', '', '已撤销'));
    if (actions.childNodes.length) summary.append(actions);
    if (undoResultNode) summary.append(undoResultNode);
    turn.node.append(summary);
    announce(text.textContent);
  }

  function applyAccountIdentity(nextEmail) {
    const text = nextEmail || '—';
    const initial = (nextEmail || 'S').trim().charAt(0).toUpperCase() || 'S';
    $('account-email').textContent = text;
    $('account-email').title = nextEmail || '';
    $('account-avatar').textContent = initial;
    $('menu-account-email').textContent = text;
    $('menu-account-email').title = nextEmail || '';
    $('menu-account-avatar').textContent = initial;
  }

  function applyStatus(status) {
    statusRevision++;
    preferences.status(status);
    if (Array.isArray(status?.models)) {
      const changed = !accountModels || accountModels.join() !== status.models.join();
      accountModels = status.models;
      workState.models = availableModels(accountModels);
      if (changed) {
        renderModelPicker();
        renderControls();
        if (!$('settings-backdrop').hidden) void refreshAppInfo();
      }
      modelSelect.title = status.catalogueUnavailable ? '暂时无法读取年费模型，稍后自动重试' : '选择模型';
    }
    if (status?.email) applyAccountIdentity(status.email);
    const planLine = formatPlanLine(status);
    $('account-plan-line').textContent = planLine;
    $('account-plan-line').title = planLine;
    $('menu-account-plan').textContent = planLine;
    $('menu-account-plan').title = planLine;

    const connection = ['ok', 'error', 'unknown'].includes(status?.connection) ? status.connection : 'unknown';
    const node = $('connection');
    const previous = node.dataset.state;
    node.dataset.state = connection;
    const label = { ok: 'SynthOS 连接正常', error: 'SynthOS 连接异常', unknown: '连接状态未知' }[connection];
    node.title = status?.lastError ? label + ' · ' + status.lastError : label;
    node.setAttribute('aria-label', node.title);
    if (previous !== connection && connection !== 'unknown') announce(node.title);
  }

  /* Popover Menus & Modal Management */
  function setWorkspaceMenu(open) {
    workspaceMenuOpen = !!open;
    if (workspaceMenuOpen) {
      setPermissionMenu(false);
      setAccountMenu(false);
      menu.close();
    }
    $('workspace-menu').hidden = !workspaceMenuOpen;
    $('header-workspace').setAttribute('aria-expanded', workspaceMenuOpen ? 'true' : 'false');
  }

  function setPermissionMenu(open, { returnFocus = false } = {}) {
    permissionMenuOpen = !!open;
    if (permissionMenuOpen) {
      setWorkspaceMenu(false);
      setAccountMenu(false);
      menu.close();
    }
    $('permission-menu').hidden = !permissionMenuOpen;
    $('permission-btn').setAttribute('aria-expanded', permissionMenuOpen ? 'true' : 'false');
    if (!permissionMenuOpen && returnFocus) $('permission-btn').focus();
  }

  function setAccountSubmenu(open) {
    if (submenuCloseTimer) {
      clearTimeout(submenuCloseTimer);
      submenuCloseTimer = null;
    }
    accountSubmenuOpen = !!open && accountMenuOpen;
    $('account-submenu').hidden = !accountSubmenuOpen;
    $('menu-more-trigger').setAttribute('aria-expanded', accountSubmenuOpen ? 'true' : 'false');
  }

  function setAccountMenu(open, { returnFocus = false } = {}) {
    accountMenuOpen = !!open;
    if (accountMenuOpen) {
      setWorkspaceMenu(false);
      setPermissionMenu(false);
      menu.close();
    } else {
      setAccountSubmenu(false);
    }
    $('account-menu').hidden = !accountMenuOpen;
    $('account-trigger').setAttribute('aria-expanded', accountMenuOpen ? 'true' : 'false');
    if (!accountMenuOpen && returnFocus) $('account-trigger').focus();
  }

  function closeAllMenus() {
    menu.close();
    completions.close();
    setWorkspaceMenu(false);
    setPermissionMenu(false);
    setAccountMenu(false);
  }

  async function openSettingsModal({ focusUpdate = false } = {}) {
    closeAllMenus();
    if (!settingsOpen) {
      settingsReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : $('account-trigger');
    }
    settingsOpen = true;
    $('workbench').inert = true;
    applyAppInfo(appInfo);
    preferences.select(focusUpdate ? 'account' : 'general');
    renderUpdateUI();
    $('settings-backdrop').hidden = false;
    if (focusUpdate) {
      $('settings-update-section').scrollIntoView({ block: 'nearest' });
      const target = [
        $('update-download-btn'),
        $('update-install-btn'),
        $('update-cancel-btn'),
        $('update-retry-btn'),
        $('update-check-btn')
      ].find(el => el && !el.hidden && !el.disabled) || $('settings-close');
      target.focus();
    } else {
      $('settings-close').focus();
    }
    await refreshAppInfo();
  }

  function closeSettingsModal({ returnFocus = true } = {}) {
    if (!settingsOpen) return;
    settingsOpen = false;
    $('workbench').inert = false;
    $('settings-backdrop').hidden = true;
    if (returnFocus && settingsReturnFocus && document.contains(settingsReturnFocus)) {
      settingsReturnFocus.focus();
    }
    settingsReturnFocus = null;
  }

  /* Projects Sidebar */
  function applyProjectsCollapse() {
    $('projects-toggle').setAttribute('aria-expanded', projectsCollapsed ? 'false' : 'true');
    $('projects-list').hidden = projectsCollapsed;
  }

  function applyProjects(payload) {
    if (payload?.threads) threads = payload.threads;
    if (Array.isArray(payload)) {
      projectsState = {
        projects: payload,
        activePath: payload.some(p => p.path === projectsState.activePath) ? projectsState.activePath : null
      };
    } else if (payload && typeof payload === 'object') {
      projectsState = {
        projects: Array.isArray(payload.projects) ? payload.projects : projectsState.projects,
        activePath: payload.activePath !== undefined ? payload.activePath : projectsState.activePath
      };
    }
    renderProjects();
  }

  async function refreshProjects(epoch) {
    if (typeof api.getProjects !== 'function') return;
    try {
      const data = await api.getProjects();
      if (epoch !== authEpoch || !loggedIn) return;
      applyProjects(data);
    } catch { /* ignore if backend doesn't support getProjects yet */ }
  }

  function createProjectRow({ path, name, isDefault, isActive, missing, historyOnly }) {
    const locked = busy;
    const row = element('div', 'project-row' + (isActive ? ' is-active' : '') + (missing ? ' is-missing' : ''));
    row.setAttribute('role', 'listitem');

    const selectBtn = element('button', 'project-select-btn');
    selectBtn.type = 'button';
    selectBtn.disabled = locked;
    if (isActive) selectBtn.setAttribute('aria-current', 'true');
    selectBtn.title = isDefault
      ? '默认工作区'
      : missing
        ? path + '（已不存在）'
        : path;

    selectBtn.append(icon('folder'));
    selectBtn.append(element('span', 'project-name', name));
    if (historyOnly) {
      selectBtn.append(element('span', 'project-tag', '仅历史'));
      selectBtn.onclick = () => row.querySelector('.tree-toggle').click();
      row.append(selectBtn);
      return row;
    }
    if (missing) {
      selectBtn.append(element('span', 'project-tag is-missing', '已不存在'));
    }

    selectBtn.addEventListener('click', () => {
      if (isDefault) {
        void switchToDefaultWorkspace();
      } else if (missing) {
        showToast('该文件夹已不存在，可右键或点「…」从列表移除');
      } else {
        void switchToProject(path);
      }
    });

    const moreBtn = element('button', 'project-more-btn', '…');
    moreBtn.type = 'button';
    moreBtn.setAttribute('aria-label', (isDefault ? '默认工作区' : name) + ' 更多操作');
    moreBtn.setAttribute('aria-haspopup', 'menu');
    moreBtn.addEventListener('click', event => {
      event.stopPropagation();
      projectActions(moreBtn, path, missing);
    });

    row.addEventListener('contextmenu', event => {
      event.preventDefault();
      event.stopPropagation();
      projectActions(moreBtn, path, missing, { x: event.clientX, y: event.clientY });
    });

    row.append(selectBtn, moreBtn);
    return row;
  }


  function renderTabs() {
    const strip = $('thread-tabs');
    const opened = tabs.list(threads);
    strip.hidden = opened.length < 2;
    strip.replaceChildren();
    if (strip.hidden) return;
    for (const item of opened) {
      const tab = element('div', 'thread-tab');
      const active = workState.localId === item.id;
      tab.classList.toggle('active', active);
      const pick = button('', 'tab-pick', () => navigate(() => api.selectThread(item.id)));
      pick.title = (basename(item.project) || '默认工作区') + ' · ' + item.title;
      if (active) pick.setAttribute('aria-current', 'page');
      if (item.running || item.unread) {
        const dot = element('span', 'tab-dot');
        dot.classList.add(item.pending ? 'pending' : item.running ? 'running' : 'unread');
        dot.title = item.pending ? '等待审批' : item.running ? '进行中' : '新结果';
        pick.append(dot);
      } else if (item.worktree) pick.append(icon('branch'));
      pick.append(element('span', 'thread-name', item.title));
      const close = button('', 'tab-close', async () => {
        if (workState.localId === item.id) {
          const next = tabs.neighbor(item.id);
          if (!next) return;
          await navigate(() => api.selectThread(next));
          if (workState.localId === item.id) return;
        }
        tabs.close(item.id);
        renderTabs();
      });
      close.append(icon('close'));
      close.title = '关闭标签页';
      close.setAttribute('aria-label', '关闭标签页 ' + item.title);
      tab.oncontextmenu = e => { e.preventDefault(); threadActions(pick, item, { x: e.clientX, y: e.clientY }); };
      tab.append(pick, close);
      strip.append(tab);
    }
    strip.querySelector('.active')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }

  function threadRow(item) {
    const row = element('div', 'thread-row');
    row.dataset.id = item.id;
    row.classList.toggle('legacy', !!item.legacy);
    row.classList.toggle('active', item.id === workState.localId);
    row.classList.toggle('running', !!item.running);
    row.classList.toggle('unread', !!item.unread);
    row.classList.toggle('pending', !!item.pending);
    const pick = button('', 'thread-select', event =>
      navigate(() => api.selectThread(item.id), isMac() ? event.metaKey : event.ctrlKey));
    pick.title = item.title;
    if (item.id === workState.localId) pick.setAttribute('aria-current', 'true');
    if (item.pinned || item.worktree) pick.append(icon(item.pinned ? 'pin' : 'branch'));
    if (item.textOnly) pick.append(icon('chat'));
    pick.append(element('span', 'thread-name', item.title));
    if (item.legacy) pick.append(element('span', 'legacy-tag', '旧版'));
    const min = Math.floor((Date.now() - item.updatedAt) / 60000);
    const age = min <= 0 ? '刚刚' : min < 60 ? min + ' 分' : min < 1440 ? Math.floor(min / 60) + ' 时' : Math.floor(min / 1440) + ' 天';
    const status = element('span', 'thread-status', item.pending ? '待批准' : item.running || item.unread ? '' : age);
    status.title = item.pending ? '等待审批' : item.running ? '进行中' : item.unread ? '新结果' : new Date(item.updatedAt).toLocaleString();
    pick.append(status);
    const more = button('…', 'thread-more', e => { e.stopPropagation(); threadActions(more, item); });
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-label', item.title + ' 更多操作');
    row.oncontextmenu = e => { e.preventDefault(); threadActions(more, item, { x: e.clientX, y: e.clientY }); };
    row.append(pick, more);
    return row;
  }

  function renderProjects() {
    renderTabs();
    const container = $('projects-list');
    const top = container.scrollTop;
    const fragment = document.createDocumentFragment();
    const projects = [{ path: null, name: '默认工作区' }, ...projectsState.projects];
    // Removed or evicted 0.3.x projects remain readable for this account only.
    // Showing them here never grants a directory access or changes projects.json.
    for (const item of threads) {
      if (item.legacy && !item.archived && item.project && !projects.some(p => p.path === item.project)) {
        projects.push({ path: item.project, name: basename(item.project), historyOnly: true });
      }
    }
    for (const project of projects) {
      const { path, name, missing } = project;
      const isDefault = path === null;
      const isActive = projectsState.activePath === path;
      const group = element('div', 'thread-group');
      const row = createProjectRow({ path, name, isActive, isDefault, missing, historyOnly: project.historyOnly });
      const items = threads.filter(t => t.project === path && !t.archived && (!project.historyOnly || t.legacy));
      const folded = collapsed.has(path);
      const toggle = button('', 'tree-toggle', () => {
        if (folded) collapsed.delete(path);
        else collapsed.add(path);
        renderProjects();
      });
      toggle.setAttribute('aria-label', (folded ? '展开 ' : '收起 ') + name);
      toggle.setAttribute('aria-expanded', String(!folded));
      toggle.append(icon(folded ? 'right' : 'down'));
      row.prepend(toggle);
      group.append(row);
      if (!folded) group.append(...items.map(threadRow));
      fragment.append(group);
    }
    if (!projectsState.projects.length) {
      const pickBtn = element('button', 'project-pick-btn');
      pickBtn.append(icon('plus'), element('span', '', '选择本地文件夹...'));
      pickBtn.onclick = chooseWorkspace;
      fragment.append(pickBtn);
    }
    const archived = threads.filter(t => t.archived && (t.legacy || !t.project || projectsState.projects.some(p => p.path === t.project)));
    if (archived.length) {
      const group = element('details', 'archived-threads');
      group.open = !!container.querySelector('.archived-threads[open]');
      group.append(element('summary', '', '已归档 (' + archived.length + ')'), ...archived.map(threadRow));
      fragment.append(group);
    }
    container.replaceChildren(fragment);
    container.scrollTop = top;
  }

  function renderAttachments() {
    const container = $('attachment-list');
    container.replaceChildren();
    container.hidden = pendingAttachments.length === 0;
    const locked = workState.running || sending || busy;
    for (const file of pendingAttachments) {
      const chip = element('span', 'attachment-chip');
      chip.title = file.copied ? '已拷贝至工作区：' + file.relativePath : '工作区文件：' + file.relativePath;
      chip.append(element('span', 'attachment-chip-name', file.relativePath));
      const remove = element('button', 'attachment-chip-remove', '×');
      remove.type = 'button';
      remove.disabled = locked;
      remove.setAttribute('aria-label', '移除附件 ' + file.relativePath);
      remove.addEventListener('click', () => {
        pendingAttachments = pendingAttachments.filter(item => item.relativePath !== file.relativePath);
        renderAttachments();
      });
      chip.append(remove);
      container.append(chip);
    }
    renderControls();
  }

  function clearAttachments() {
    pendingAttachments = [];
    renderAttachments();
  }

  function addImportedFiles(files) {
    if (!Array.isArray(files) || !files.length) return;
    const existing = new Set(pendingAttachments.map(item => item.relativePath));
    let added = 0;
    for (const file of files) {
      if (!file || typeof file.relativePath !== 'string' || !file.relativePath) continue;
      if (existing.has(file.relativePath)) continue;
      existing.add(file.relativePath);
      pendingAttachments.push(file);
      added++;
    }
    renderAttachments();
    if (added > 0) announce('已添加 ' + added + ' 个文件到当前工作区');
  }

  function renderPermissionMode() {
    const mode = normalizePermissionMode(workState.permissionMode);
    const btn = $('permission-btn');
    $('permission-label').textContent = PERMISSION_MODES[mode].chipLabel;
    btn.classList.toggle('permission-full', mode === 'full');
    btn.dataset.permissionMode = mode;
    for (const option of $('permission-menu').querySelectorAll('[data-permission-mode]')) {
      option.setAttribute('aria-checked', option.dataset.permissionMode === mode ? 'true' : 'false');
    }
  }

  function availableModels(models) {
    return workState.textOnly ? models.filter(id => id.startsWith('gpt-')) : models;
  }

  function applyWorkState(state, newTab = false) {
    const { history, threads: nextThreads, ...next } = state;
    const switching = next.localId && next.localId !== workState.localId;
    if (switching) {
      tabs.select(workState.localId, next.localId, newTab || workState.running || sending);
      if (workState.localId) drafts.set(workState.localId, { text: prompt.value, attachments: pendingAttachments });
      sendAttempt++;
      sending = stopping = false;
      clearTimeline();
      displayBranch({ git: false });
      completions.close();
      const draft = drafts.get(next.localId);
      pendingAttachments = draft?.attachments || [];
      prompt.value = draft?.text || '';
      collapsed.delete(next.project);
    }
    if (nextThreads) threads = nextThreads;
    workState = switching ? next : { ...workState, ...next };
    // An older IPC work snapshot can arrive after the authenticated catalogue.
    if (accountModels) workState.models = availableModels(accountModels);
    $('workbench').classList.toggle('text-only', !!workState.textOnly);
    $('empty-heading').textContent = workState.textOnly ? '今天想聊什么？' : '今天想完成什么？';
    prompt.placeholder = workState.textOnly ? '输入消息' : '描述任务，输入 @ 引用文件，或用 / 选择指令';
    if (switching) {
      if (workState.textOnly) {
        terminal.toggle(false);
        review.toggle(false);
      }
      terminal.select();
      renderAttachments();
      replaying = true;
      try { for (const event of history || []) handleEvent(event); }
      finally { replaying = false; }
      workState.running = !!state.running;
      followScroll(true);
      void refreshRepo();
      void review.refresh(true);
    }
    applyHeading();
    workState.permissionMode = normalizePermissionMode(workState.permissionMode);
    const workspace = workState.workspace;
    const isCustom = workState.workspaceMode === 'custom';
    const baseName = basename(workspace);
    const displayName = isCustom ? (workState.workspaceLabel || baseName || '本地文件夹') : '默认工作区';

    if (isCustom && workspace) {
      projectsState.activePath = workState.project || workspace;
    } else {
      projectsState.activePath = null;
    }

    const headerWrap = $('header-workspace');
    const headerLabel = $('header-workspace-label');
    headerWrap.dataset.ready = workspace ? 'true' : 'false';
    headerLabel.textContent = displayName;
    headerLabel.title = isCustom && workspace ? workspace : '默认工作区';
    $('empty-project-name').textContent = displayName;
    $('composer-workspace-label').textContent = displayName;
    $('composer-workspace-btn').title = isCustom && workspace ? '当前工作区：' + workspace : '默认工作区';
    $('workspace-menu-path').textContent = isCustom && workspace ? workspace : '默认工作区';
    $('menu-reset-workspace').hidden = !isCustom;

    renderModelPicker();
    $('effort').value = workState.effort || 'medium';
    renderPermissionMode();
    renderProjects();
    renderControls();
  }

  function modelUnavailable() {
    return !!workState.model && !workState.models?.includes(workState.model);
  }

  // Keep local navigation usable after a model entitlement changes. The main
  // process parses the entire request and still gates every actual model turn.
  function canTryBrowser() {
    return !workState.textOnly && !pendingAttachments.length &&
      /^(?:(?:请你?|麻烦你?)?(?:帮我)?\s*(?:(?:用|使用|通过|在)\s*(?:系统)?(?:默认)?浏览器(?:中|里)?\s*(?:帮我)?)?(?:打开|访问|进入)|(?:please\s+)?(?:open|visit)\s)/iu.test(prompt.value.trim());
  }

  function renderModelPicker() {
    const choices = (workState.models || []).map(id => new Option(id, id));
    if (modelUnavailable()) {
      const unavailable = new Option('请选择可用模型', '');
      unavailable.disabled = true;
      choices.unshift(unavailable);
    }
    modelSelect.replaceChildren(...choices);
    modelSelect.value = modelUnavailable() ? '' : workState.model || '';
  }

  function renderControls() {
    const running = workState.running || sending;
    const locked = running || busy;
    const hasContent = Boolean(prompt.value.trim() || pendingAttachments.length > 0);
    const suggestion = suggestedResearch();
    $('research-suggestion').hidden = locked || !suggestion || suggestion.command || !api.getResearch;
    if (suggestion) $('research-suggestion-text').textContent = suggestion.tab === 'local' ? '用文献助手整理 PDF' : '在文献助手中检索';
    $('new-thread').disabled = busy;
    $('new-text-chat').disabled = busy;
    $('menu-pick-workspace').disabled = busy;
    $('menu-reset-workspace').disabled = busy;
    $('header-workspace').disabled = busy;
    $('composer-workspace-btn').disabled = busy;
    const unavailable = !!workState.cleaned || !!workState.readOnly;
    $('history-readonly').hidden = !workState.readOnly;
    $('effort').disabled = locked || unavailable;
    $('attach-files').disabled = locked || unavailable;
    $('permission-btn').disabled = permissionInFlight || unavailable;
    $('menu-open-workspace').disabled = !!workState.readOnly || (!workState.workspace && typeof api.revealProject !== 'function');
    for (const id of ['terminal-toggle', 'open-default', 'open-menu', 'environment', 'mode-button']) $(id).disabled = !!workState.readOnly;
    $('menu-logout').disabled = loggingOut;
    prompt.disabled = busy || unavailable;
    modelSelect.disabled = locked || unavailable || !workState.models?.length;
    $('send-button').hidden = running;
    $('send-button').disabled = locked || unavailable || !hasContent || (modelUnavailable() && !suggestion?.command && !canTryBrowser());
    $('stop-button').hidden = !running;
    $('stop-button').disabled = stopping;
    for (const card of document.querySelectorAll('.template-card')) card.disabled = locked;
    for (const node of undoButtons) node.disabled = locked || node.dataset.done === 'true';
    for (const remove of document.querySelectorAll('.attachment-chip-remove')) remove.disabled = locked;
    for (const btn of $('projects-list').querySelectorAll('.project-select-btn, .project-pick-btn, .thread-select')) btn.disabled = busy;
  }

  async function refreshWorkbench(epoch) {
    const revision = statusRevision;
    const [state, status, projects] = await Promise.allSettled([
      api.getWorkState(),
      api.getStatus(),
      typeof api.getProjects === 'function' ? api.getProjects() : Promise.resolve(null)
    ]);
    if (epoch !== authEpoch || !loggedIn) return;
    if (state.status === 'fulfilled') applyWorkState(state.value);
    else localError(state.reason);
    if (projects.status === 'fulfilled' && projects.value) applyProjects(projects.value);
    if (state.status === 'fulfilled') void legacyHistory.start(email);
    if (status.status === 'fulfilled' && revision === statusRevision) applyStatus(status.value);
    else if (status.status === 'rejected' && revision === statusRevision) {
      applyStatus({ connection: 'error', lastError: errorMessage(status.reason) });
    }
  }

  function renderLogin() {
    $('login-button').hidden = loginWaiting || !$('login-error').hidden;
    $('login-button').disabled = cancellingLogin;
    $('login-wait').hidden = !loginWaiting;
    $('cancel-login').disabled = cancellingLogin;
    const copyBtn = $('copy-login-url');
    if (copyBtn) {
      copyBtn.hidden = !loginWaiting || !loginUrl;
      copyBtn.disabled = cancellingLogin;
    }
  }

  function showLoginError(error) {
    const msg = errorMessage(error, '登录失败，请重试。');
    const disabled = error?.code === 'DEVELOPER_API_NOT_ENABLED' || /尚未开通开发者 API|免费试用账号暂不支持|仅支持有效付费订阅/.test(msg);
    loginErrorAction = disabled ? 'website' : 'retry';
    $('login-error-message').textContent = msg;
    $('login-error-action').textContent = disabled ? '打开 SynthOS 网页版' : '重试';
    $('login-error').hidden = false;
    renderLogin();
    announce($('login-error-message').textContent);
  }

  function handleAuth(state) {
    const next = !!state?.loggedIn;
    const nextEmail = state?.email || null;
    const changed = !loggedInKnown || next !== loggedIn || (next && nextEmail !== email);
    loggedInKnown = true;
    if (!changed) return;
    loggedIn = next;
    email = nextEmail;
    authEpoch++;
    loginAttempt++;
    sendAttempt++;
    loginWaiting = false;
    cancellingLogin = false;
    loggingOut = false;
    $('login-error').hidden = true;
    $('login-screen').hidden = loggedIn;
    $('workbench').hidden = !loggedIn;
    busy = sending = stopping = permissionInFlight = false;
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    $('app-toast').hidden = true;
    closeAllMenus();
    closeSettingsModal({ returnFocus: false });
    legacyHistory.reset();
    clearAttachments();
    clearTimeline();
    threads = [];
    drafts.clear();
    tabs.clear();
    renderTabs();
    terminal.clear();
    library.reset();
    accountModels = null;
    workState.models = [];
    workState.model = null;
    renderModelPicker();
    $('pref-model').replaceChildren();
    workState.localId = null;
    workState.cleaned = false;
    workState.readOnly = false;
    workState.worktree = null;
    workState.title = '';
    review.toggle(false);
    prompt.value = '';
    if (loggedIn) {
      applyAccountIdentity(email);
      applyStatus({ connection: 'unknown' });
      projectsState = { projects: [], activePath: null };
      applyWorkState({
        workspace: null, workspaceMode: 'default', workspaceLabel: '默认工作区',
        model: null, models: [], running: false, threadId: null, permissionMode: 'ask', textOnly: false
      });
      announce('已登录 SynthOS');
      void refreshWorkbench(authEpoch);
      void webHistory.start(email);
      void library.refresh();
    } else {
      renderLogin();
      announce('请登录 SynthOS');
    }
  }

  async function login() {
    if (loginWaiting || cancellingLogin) return;
    const attempt = ++loginAttempt;
    $('login-error').hidden = true;
    loginWaiting = true;
    renderLogin();
    announce('请在浏览器中完成授权');
    try {
      const result = await api.login();
      if (attempt === loginAttempt) handleAuth({ loggedIn: true, email: result.email });
    } catch (error) {
      if (attempt !== loginAttempt) return;
      loginWaiting = false;
      showLoginError(error);
    } finally {
      if (attempt === loginAttempt) {
        loginWaiting = false;
        renderLogin();
      }
    }
  }

  async function performLogout() {
    if (loggingOut) return;
    closeAllMenus();
    closeSettingsModal({ returnFocus: false });
    loggingOut = true;
    renderControls();
    try {
      await api.logout();
      handleAuth({ loggedIn: false, email: null });
    } catch (error) {
      loggingOut = false;
      renderControls();
      if (loggedIn) localError(error);
    }
  }

  async function openWebsitePath(webPath = '/') {
    closeAllMenus();
    try {
      await api.openWebsite(webPath);
    } catch (error) {
      if (loggedIn) localError(error);
    }
  }

  async function openDefaultRoot() {
    closeAllMenus();
    try {
      if (typeof api.openDefaultWorkspaceRoot === 'function') {
        await api.openDefaultWorkspaceRoot();
      } else if (typeof api.revealProject === 'function') {
        await api.revealProject(null);
      } else {
        await api.openWorkspace();
      }
    } catch (error) {
      if (loggedIn) localError(error);
    }
  }

  async function revealProjectPath(projectPath) {
    closeAllMenus();
    try {
      if (typeof api.revealProject === 'function') {
        await api.revealProject(projectPath);
      } else {
        await api.openWorkspace();
      }
    } catch (error) {
      if (loggedIn) localError(error);
    }
  }

  function chooseWorkspace() { return navigate(() => api.pickWorkspace()); }
  function switchToDefaultWorkspace() { return navigate(() => api.useDefaultWorkspace()); }
  function switchToProject(projectPath) { return navigate(() => api.selectProject(projectPath)); }

  async function removeProjectByPath(projectPath) {
    menu.close();
    if (!projectPath || busy || typeof api.removeProject !== 'function') return;
    const epoch = authEpoch;
    const wasActive = projectsState.activePath === projectPath;
    busy = true;
    renderControls();
    try {
      const updated = await api.removeProject(projectPath);
      if (epoch !== authEpoch) return;
      for (const item of threads) if (item.project === projectPath) tabs.close(item.id);
      applyProjects(updated);
      if (wasActive) {
        const state = await api.getWorkState().catch(() => null);
        if (epoch === authEpoch && state) {
          applyWorkState(state);
        }
      }
      announce('已从项目列表移除');
    } catch (error) { if (epoch === authEpoch) localError(error); }
    finally { if (epoch === authEpoch) { busy = false; renderControls(); } }
  }

  function startNewThread() {
    closeSettingsModal({ returnFocus: false });
    return navigate(async () => {
      const result = await api.newThread();
      return result?.localId ? result : api.getWorkState();
    }, !!(workState.threadId || prompt.value || pendingAttachments.length));
  }

  async function pickAttachFiles() {
    closeAllMenus();
    if (busy || workState.running || sending || !api.pickFiles) return;
    const epoch = authEpoch;
    busy = true;
    renderControls();
    try {
      const result = await api.pickFiles();
      if (epoch !== authEpoch || result?.canceled) return;
      if (result?.state) applyWorkState(result.state);
      addImportedFiles(result?.files || []);
    } catch (error) { if (epoch === authEpoch) localError(error); }
    finally { if (epoch === authEpoch) { busy = false; renderControls(); } }
  }

  async function importDroppedFiles(fileList) {
    if (!loggedIn || busy || workState.running || sending || !api.importFiles) return;
    const items = Array.from(fileList || []);
    if (!items.length) return;
    const paths = [];
    for (const file of items) {
      const resolved = typeof api.getPathForFile === 'function' ? api.getPathForFile(file) : '';
      if (resolved) paths.push(resolved);
    }
    if (!paths.length) {
      localError(new Error('未能读取拖入的本地文件路径，请从本地文件夹拖入或点击「添加文件」按钮'));
      return;
    }
    const epoch = authEpoch;
    busy = true;
    renderControls();
    try {
      const result = await api.importFiles(paths);
      if (epoch !== authEpoch) return;
      if (result?.state) applyWorkState(result.state);
      addImportedFiles(result?.files || []);
    } catch (error) { if (epoch === authEpoch) localError(error); }
    finally { if (epoch === authEpoch) { busy = false; renderControls(); } }
  }

  /* Login Controls */
  $('login-button').addEventListener('click', () => void login());
  $('login-error-action').addEventListener('click', async () => {
    if (loginErrorAction === 'retry') void login();
    else {
      try {
        await api.openWebsite('/');
        $('login-error').hidden = true;
        renderLogin();
      } catch (error) { showLoginError(error); }
    }
  });
  $('cancel-login').addEventListener('click', async () => {
    loginAttempt++;
    loginWaiting = false;
    loginUrl = null;
    cancellingLogin = true;
    renderLogin();
    announce('已取消登录');
    try { await api.logout(); }
    catch (error) { if (!loggedIn) showLoginError(error); }
    finally {
      cancellingLogin = false;
      renderLogin();
    }
  });
  $('copy-login-url')?.addEventListener('click', async () => {
    if (!loginUrl) return;
    const copyBtn = $('copy-login-url');
    try {
      await navigator.clipboard.writeText(loginUrl);
      copyBtn.textContent = '已复制';
      announce('已复制登录链接');
      setTimeout(() => { if (copyBtn.textContent === '已复制') copyBtn.textContent = '复制链接'; }, 2000);
    } catch {
      announce('复制链接失败');
    }
  });

  /* Sidebar & Header Controls */
  $('new-thread').addEventListener('click', () => void startNewThread());
  $('new-text-chat').addEventListener('click', () => {
    closeSettingsModal({ returnFocus: false });
    void navigate(() => api.createThread({ project: null, mode: 'chat' }), !!(workState.threadId || prompt.value || pendingAttachments.length));
  });
  $('projects-toggle').addEventListener('click', () => {
    projectsCollapsed = !projectsCollapsed;
    writeStoredBool(PROJECTS_COLLAPSED_KEY, projectsCollapsed);
    applyProjectsCollapse();
  });

  $('menu-pick-workspace').addEventListener('click', () => void chooseWorkspace());
  $('menu-reset-workspace').addEventListener('click', () => void switchToDefaultWorkspace());
  $('menu-open-workspace').addEventListener('click', () => {
    void revealProjectPath(null);
  });
  $('header-workspace').addEventListener('click', event => {
    event.stopPropagation();
    setWorkspaceMenu(!workspaceMenuOpen);
  });
  $('composer-workspace-btn').addEventListener('click', event => {
    event.stopPropagation();
    setWorkspaceMenu(!workspaceMenuOpen);
  });
  $('attach-files').addEventListener('click', () => void pickAttachFiles());

  /* Permission Mode Popover & Keyboard Navigation */
  function permissionMenuItems() {
    return Array.from($('permission-menu').querySelectorAll('[role="menuitemradio"]'))
      .filter(el => !el.hidden && !el.disabled);
  }

  function focusCheckedPermissionItem() {
    const items = permissionMenuItems();
    const checked = items.find(el => el.getAttribute('aria-checked') === 'true');
    (checked || items[0])?.focus();
  }

  async function selectPermissionMode(mode, { returnFocus = false } = {}) {
    setPermissionMenu(false, { returnFocus });
    if (permissionInFlight) return;
    if (mode === 'full' && !await askUser('允许完全访问这台电脑？', {
      detail: '本对话将关闭沙箱与审批。AI 可以联网和修改工作区外的文件，这些操作无法用工作区快照撤销。', action: '全自动放行', danger: true
    })) return;
    const epoch = authEpoch;
    permissionInFlight = true;
    renderControls();
    try {
      const id = workState.localId;
      const state = await api.setPermissionMode(mode, id);
      if (epoch !== authEpoch || id !== workState.localId) return;
      if (state && typeof state === 'object') applyWorkState(state);
      const applied = normalizePermissionMode(workState.permissionMode);
      announce('权限模式已切换为' + PERMISSION_MODES[applied].menuLabel);
    } catch (error) {
      if (epoch === authEpoch) localError(error);
    } finally {
      if (epoch === authEpoch) {
        permissionInFlight = false;
        renderControls();
        if (returnFocus && (!document.activeElement || document.activeElement === document.body)) {
          $('permission-btn').focus();
        }
      }
    }
  }

  $('permission-btn').addEventListener('click', event => {
    event.stopPropagation();
    if (permissionInFlight) return;
    const next = !permissionMenuOpen;
    setPermissionMenu(next);
    if (next && event.detail === 0) {
      focusCheckedPermissionItem();
    }
  });

  $('permission-btn').addEventListener('keydown', event => {
    if (permissionInFlight) return;
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      if (!permissionMenuOpen) setPermissionMenu(true);
      const items = permissionMenuItems();
      if (event.key === 'ArrowUp') items.at(-1)?.focus();
      else focusCheckedPermissionItem();
    }
  });

  $('permission-menu').addEventListener('click', event => {
    const option = event.target.closest('[data-permission-mode]');
    if (!option || !$('permission-menu').contains(option)) return;
    event.stopPropagation();
    void selectPermissionMode(option.dataset.permissionMode, { returnFocus: event.detail === 0 });
  });

  $('permission-menu').addEventListener('keydown', event => {
    const items = permissionMenuItems();
    const idx = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!items.length) return;
      items[idx < 0 ? 0 : (idx + 1) % items.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!items.length) return;
      items[idx < 0 ? items.length - 1 : (idx - 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items.at(-1)?.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setPermissionMenu(false, { returnFocus: true });
    } else if (event.key === 'Enter' || event.key === ' ') {
      const option = document.activeElement?.closest('[data-permission-mode]');
      if (option && $('permission-menu').contains(option)) {
        event.preventDefault();
        void selectPermissionMode(option.dataset.permissionMode, { returnFocus: true });
      }
    }
  });

  /* Account Popover Menu & Keyboard Navigation */
  function mainAccountMenuItems() {
    return Array.from($('account-menu').querySelectorAll(':scope > [role="menuitem"], :scope > .submenu-wrap > [role="menuitem"]'))
      .filter(el => !el.hidden && !el.disabled);
  }

  function submenuItems() {
    return Array.from($('account-submenu').querySelectorAll('[role="menuitem"]'))
      .filter(el => !el.hidden && !el.disabled);
  }

  $('account-trigger').addEventListener('click', event => {
    event.stopPropagation();
    const next = !accountMenuOpen;
    setAccountMenu(next);
    if (next && event.detail === 0) {
      const items = mainAccountMenuItems();
      items[0]?.focus();
    }
  });

  $('account-trigger').addEventListener('keydown', event => {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      setAccountMenu(true);
      const items = mainAccountMenuItems();
      (event.key === 'ArrowUp' ? items.at(-1) : items[0])?.focus();
    }
  });

  $('menu-more-wrap').addEventListener('mouseenter', () => {
    if (accountMenuOpen) setAccountSubmenu(true);
  });
  $('menu-more-wrap').addEventListener('mouseleave', () => {
    if (submenuCloseTimer) clearTimeout(submenuCloseTimer);
    submenuCloseTimer = setTimeout(() => setAccountSubmenu(false), 120);
  });
  $('menu-more-trigger').addEventListener('click', event => {
    event.stopPropagation();
    setAccountSubmenu(!accountSubmenuOpen);
  });

  $('account-menu').addEventListener('keydown', event => {
    const inSubmenu = $('account-submenu').contains(document.activeElement);
    if (inSubmenu) {
      const items = submenuItems();
      const idx = items.indexOf(document.activeElement);
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        items[(idx + 1) % items.length]?.focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        items[(idx - 1 + items.length) % items.length]?.focus();
      } else if (event.key === 'ArrowLeft' || event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setAccountSubmenu(false);
        $('menu-more-trigger').focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        items[0]?.focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        items.at(-1)?.focus();
      }
      return;
    }

    const items = mainAccountMenuItems();
    const idx = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(idx + 1) % items.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(idx - 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items.at(-1)?.focus();
    } else if (event.key === 'ArrowRight' && document.activeElement === $('menu-more-trigger')) {
      event.preventDefault();
      setAccountSubmenu(true);
      submenuItems()[0]?.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setAccountMenu(false, { returnFocus: true });
    }
  });

  $('menu-upgrade').addEventListener('click', () => void openWebsitePath('/?settings=billing'));
  $('menu-billing').addEventListener('click', () => void openWebsitePath('/?settings=billing'));
  $('menu-import').addEventListener('click', () => void openWebsitePath('/?settings=import_data'));
  $('menu-personalization').addEventListener('click', () => void openWebsitePath('/?settings=personalization'));
  $('submenu-open-default-root').addEventListener('click', () => void openDefaultRoot());
  $('submenu-open-website').addEventListener('click', () => void openWebsitePath('/'));
  $('submenu-show-version').addEventListener('click', async () => {
    setAccountMenu(false, { returnFocus: true });
    await refreshAppInfo();
    showToast(versionText());
  });
  $('menu-update').addEventListener('click', () => void openSettingsModal({ focusUpdate: true }));
  $('menu-settings').addEventListener('click', () => void openSettingsModal());
  $('menu-logout').addEventListener('click', () => void performLogout());

  /* Settings Modal */
  $('settings-close').addEventListener('click', () => closeSettingsModal());
  $('settings-backdrop').addEventListener('click', event => {
    if (event.target === $('settings-backdrop')) closeSettingsModal();
  });
  $('settings-open-workspace-root').addEventListener('click', () => void openDefaultRoot());
  $('settings-open-website').addEventListener('click', () => void openWebsitePath('/'));
  $('update-check-btn').addEventListener('click', () => void runUpdateAction('checkForUpdates', '检查更新失败，请重试。'));
  $('update-download-btn').addEventListener('click', () => void runUpdateAction('downloadUpdate', '下载更新失败，请重试。'));
  $('update-cancel-btn').addEventListener('click', () => void runUpdateAction('cancelUpdate', '取消下载失败，请重试。'));
  $('update-install-btn').addEventListener('click', () => {
    const isOpenAction = updateState.action === 'open' || (!updateState.action && isMac());
    void runUpdateAction('installUpdate', '启动安装失败，请重试。', () => {
      if (isOpenAction) macInstallOpened = true;
    });
  });
  $('update-retry-btn').addEventListener('click', () => {
    const action = shouldRetryDownload() ? 'downloadUpdate' : 'checkForUpdates';
    void runUpdateAction(action, '重试失败，请稍后再试。');
  });
  $('theme-segmented').addEventListener('click', async event => {
    const option = event.target.closest('[data-theme-value]');
    if (!option) return;
    const nextTheme = option.dataset.themeValue;
    if (!['system', 'light', 'dark'].includes(nextTheme)) return;
    applyThemePreference(nextTheme);
    if (typeof api.setTheme === 'function') {
      try {
        const updated = await api.setTheme(nextTheme);
        if (updated) applyAppInfo(updated);
      } catch (error) {
        applyThemePreference(appInfo.theme);
        showToast(errorMessage(error, '切换主题失败'));
      }
    } else {
      appInfo.theme = nextTheme;
    }
  });

  /* Global Outside Click & Escape Handling */
  document.addEventListener('click', event => {
    if (workspaceMenuOpen && !$('workspace-menu').contains(event.target) &&
        !$('header-workspace').contains(event.target) && !$('composer-workspace-btn').contains(event.target)) {
      setWorkspaceMenu(false);
    }
    if (permissionMenuOpen && !$('permission-menu').contains(event.target) && !$('permission-btn').contains(event.target)) {
      setPermissionMenu(false);
    }
    if (accountMenuOpen && !$('account-menu').contains(event.target) && !$('account-trigger').contains(event.target)) {
      setAccountMenu(false);
    }
  });

  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
    if (settingsOpen) {
      event.preventDefault();
      closeSettingsModal();
      return;
    }
    if (library.visible() && !accountMenuOpen && $('float-menu').hidden) {
      library.close();
      return;
    }
    if (accountSubmenuOpen) {
      event.preventDefault();
      setAccountSubmenu(false);
      $('menu-more-trigger').focus();
      return;
    }
    if (accountMenuOpen) {
      event.preventDefault();
      setAccountMenu(false, { returnFocus: true });
      return;
    }
    if (permissionMenuOpen) {
      event.preventDefault();
      setPermissionMenu(false, { returnFocus: true });
      return;
    }
    if (workspaceMenuOpen) {
      event.preventDefault();
      setWorkspaceMenu(false);
    }
  });

  $('projects-list').addEventListener('scroll', () => menu.close());

  /* Drag and Drop */
  const workMain = $('work-main');
  const dropOverlay = $('drop-overlay');
  const setDragActive = active => {
    dropOverlay.hidden = !active;
    composer.classList.toggle('drag-over', active);
  };
  const hasFileTransfer = event => {
    const types = Array.from(event.dataTransfer?.types || []);
    return types.includes('Files');
  };
  window.addEventListener('dragover', event => { event.preventDefault(); });
  window.addEventListener('drop', event => { event.preventDefault(); });
  workMain.addEventListener('dragenter', event => {
    if (!loggedIn || workState.textOnly || !hasFileTransfer(event)) return;
    event.preventDefault();
    dragDepth++;
    setDragActive(true);
  });
  workMain.addEventListener('dragover', event => {
    if (!loggedIn || workState.textOnly || !hasFileTransfer(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    setDragActive(true);
  });
  workMain.addEventListener('dragleave', event => {
    if (!loggedIn) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setDragActive(false);
  });
  workMain.addEventListener('drop', event => {
    event.preventDefault();
    dragDepth = 0;
    setDragActive(false);
    if (!loggedIn) return;
    if (workState.textOnly) return showToast('纯对话只支持文字，请新建普通对话使用附件');
    void importDroppedFiles(event.dataTransfer?.files);
  });

  /* Model, Templates & Composer */
  modelSelect.addEventListener('change', async () => {
    const epoch = authEpoch;
    busy = true;
    renderControls();
    try {
      const id = workState.localId;
      const nextModel = modelSelect.value;
      const enteringClaude = workState.threadId && !/^claude-/i.test(workState.model) && /^claude-/i.test(nextModel);
      const state = await api.setModel(nextModel, id);
      if (workState.localId !== id) return;
      if (epoch === authEpoch) {
        applyWorkState(state);
        if (enteringClaude) showToast('旧对话可能超出 Claude 上下文并回退到 GPT。新建对话可减少历史内容。');
      }
    } catch (error) {
      if (epoch === authEpoch) { modelSelect.value = workState.model || ''; localError(error); }
    } finally { if (epoch === authEpoch) { busy = false; renderControls(); } }
  });

  for (const card of document.querySelectorAll('.template-card')) {
    card.addEventListener('click', () => {
      if (card.dataset.template === 'papers') return library.openResearch({ tab: 'local' });
      prompt.value = TEMPLATES[card.dataset.template] || '';
      renderControls();
      prompt.focus();
      prompt.setSelectionRange(prompt.value.length, prompt.value.length);
    });
  }

  async function send() {
    closeAllMenus();
    const text = prompt.value.trim();
    const attachments = pendingAttachments.map(item => item.relativePath);
    if ((!text && !attachments.length) || workState.running || sending || busy) return;
    const id = workState.localId;
    if (!workState.textOnly && text === '/clear') {
      prompt.value = '';
      return startNewThread();
    }
    const intent = !workState.textOnly && researchIntent(text, attachments);
    if (intent?.command) {
      // A user-installed skill with the same name keeps its shortcut.
      const skills = await library.shortcuts();
      if (id !== workState.localId || text !== prompt.value.trim() || sending || busy) return;
      if (!skills.some(([key]) => text.split(/\s/)[0] === '/' + key)) {
        prompt.value = '';
        renderControls();
        return library.openResearch(intent);
      }
    }
    if (modelUnavailable() && !canTryBrowser()) return showToast('当前模型不可用，请确认年费权限或选择其他模型');
    if (!workState.textOnly && text === '/compact') {
      prompt.value = '';
      try { await api.compact(id); }
      catch (error) { showToast(errorMessage(error)); }
      finally { renderControls(); }
      return;
    }
    const sentAttachments = [...pendingAttachments];
    const epoch = authEpoch;
    const attempt = ++sendAttempt;
    sending = true;
    stopping = false;
    prompt.value = '';
    clearAttachments();
    mutateTimeline(() => {
      pendingTurn = makeTurn();
      addUser(pendingTurn, text, attachments);
    }, true);
    renderControls();
    announce('正在启动任务');
    try {
      const result = await api.send({ text, attachments, localId: id });
      if (epoch !== authEpoch || attempt !== sendAttempt) return;
      if (!turns.has(result.turnId)) {
        const turn = pendingTurn || makeTurn();
        turns.set(result.turnId, turn);
        addUser(turn, text, attachments);
        pendingTurn = null;
        currentTurnId = result.turnId;
        workState.running = true;
      }
      const nextState = await api.getWorkState(id).catch(() => null);
      if (epoch === authEpoch && nextState && attempt === sendAttempt) applyWorkState(nextState);
    } catch (error) {
      if (epoch !== authEpoch || attempt !== sendAttempt) return;
      mutateTimeline(() => {
        const turn = pendingTurn || lastTurn || makeTurn();
        pendingTurn = null;
        addError(turn, { message: errorMessage(error) });
      }, true);
      if (!prompt.value && text) prompt.value = text;
      if (!pendingAttachments.length && sentAttachments.length) {
        pendingAttachments = sentAttachments;
        renderAttachments();
      }
      workState.running = false;
      currentTurnId = null;
      stopping = false;
    } finally {
      if (epoch === authEpoch && attempt === sendAttempt) { sending = false; renderControls(); }
    }
  }

  composer.addEventListener('submit', event => { event.preventDefault(); void send(); });
  prompt.addEventListener('input', renderControls);
  prompt.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      void send();
    }
  });
  $('stop-button').addEventListener('click', async () => {
    if (stopping) return;
    const epoch = authEpoch;
    stopping = true;
    renderControls();
    try {
      const id = workState.localId;
      await api.interrupt(id);
      if (epoch !== authEpoch || workState.localId !== id) return;
      const state = await api.getWorkState(id);
      if (epoch !== authEpoch || workState.localId !== id) return;
      applyWorkState(state);
      if (!state.running && !sending) stopping = false;
    } catch (error) {
      if (epoch === authEpoch) { stopping = false; localError(error); }
    } finally { if (epoch === authEpoch) renderControls(); }
  });

  function handleShortcut(action) {
    if (!loggedIn) return;
    if (document.querySelector('dialog[open]')) return;
    if (action === 'toggle-terminal' || action === 'toggle-review') {
      if (workState.textOnly) return;
      library.close();
    }
    if (action === 'toggle-terminal') { terminal.toggle(); return; }
    if (action === 'toggle-review') { review.toggle(); return; }
    if (action === 'toggle-sidebar') { $('sidebar-toggle').click(); return; }
    if (action === 'new-thread') {
      void startNewThread();
    } else if (action === 'open-settings') {
      void openSettingsModal();
    }
  }

  function handleEvent(event) {
    if (!event || typeof event.type !== 'string') return;
    if (event.type === 'login-url') {
      loginUrl = event.url || null;
      const copyBtn = $('copy-login-url');
      if (copyBtn) copyBtn.textContent = '复制链接';
      renderLogin();
      return;
    }
    if (event.type === 'auth') { handleAuth(event); return; }
    if (event.type === 'update') { applyUpdateState(event); return; }
    if (event.type === 'shortcut') { handleShortcut(event.action); return; }
    if (!loggedIn) return;
    if (event.type === 'history-sync') { webHistory.sync(event); return; }
    if (event.type === 'status') { applyStatus(event); return; }
    if (event.type === 'projects') { applyProjects(event); return; }
    if (event.type === 'automations') { library.sync(event); return; }
    if (event.type === 'research-progress') { research.sync(event.progress); return; }
    if (event.type === 'threads') {
      threads = event.threads;
      const current = threads.find(t => t.id === workState.localId);
      if (current) workState.running = current.running;
      applyHeading();
      renderProjects();
      renderControls();
      return;
    }
    if (event.type === 'terminal') { terminal.handle(event); return; }
    if (!replaying && event.type === 'command-output' && event.localId) terminal.handle(event);
    if (event.localId && event.localId !== workState.localId) return;
    mutateTimeline(() => {
      if (event.type === 'turn-started') {
        if (!event.localAction) timeline.querySelector('.turn-review')?.remove();
        for (const old of event.expired || []) {
          const undo = turns.get(old)?.undoButton;
          if (undo) { undo.disabled = true; undo.dataset.done = 'true'; undo.textContent = '快照已过期'; }
        }
        const turn = turns.get(event.turnId) || pendingTurn || makeTurn();
        turns.set(event.turnId, turn);
        pendingTurn = null;
        currentTurnId = event.turnId;
        addUser(turn, event.text, event.attachments);
        workState.running = true;
        renderControls();
        announce('任务已开始');
        return;
      }
      if (event.type === 'approval-resolved') { resolveApproval(event.requestId); return; }
      const turn = getTurn(event.turnId);
      switch (event.type) {
        case 'agent-delta': agentMessage(turn, event, false); break;
        case 'agent-message': agentMessage(turn, event, true); break;
        case 'command': commandEvent(turn, event); break;
        case 'command-output': commandOutput(turn, event); break;
        case 'file-change': fileEvent(turn, event); break;
        case 'approval': createApproval(turn, event); break;
        case 'error': addError(turn, event); break;
        case 'usage': showUsage(turn, event); break;
        case 'model-fallback': {
          const reason = event.contextLimit ? '对话超出 Claude 上下文限制' : 'Claude 通道当前不可用';
          const note = reason + '，本次请求已回退到 ' + event.effectiveModel + '，按该模型计费。';
          turn.node.append(element('div', 'timeline-note', note));
          if (!replaying) announce(note);
          break;
        }
        case 'compaction':
          if (event.status === 'completed') { turn.node.append(element('div', 'timeline-note', '上下文较长，已自动压缩早先的对话')); announce('上下文已压缩'); }
          break;
        case 'compacted': turn.node.append(element('div', 'timeline-note', '对话已压缩，可继续派活')); break;
        case 'turn-completed':
          summarize(turn, event);
          if (!replaying && !event.localAction) {
            void refreshRepo();
            void review.refresh();
          }
          if (currentTurnId === event.turnId || currentTurnId === null) {
            workState.running = false;
            sending = false;
            stopping = false;
            currentTurnId = null;
            renderControls();
          }
          break;
      }
    });
  }

  applyPlatformLabels();
  applyProjectsCollapse();
  renderPermissionMode();
  renderUpdateUI();
  void refreshAppInfo();

  const unsubscribe = api.onEvent(handleEvent);
  window.addEventListener('unload', () => unsubscribe?.(), { once: true });
  const epoch = authEpoch;
  try {
    const state = await api.authState();
    if (epoch === authEpoch) handleAuth(state);
  } catch (error) {
    if (epoch === authEpoch) showLoginError(error);
  }
  void refreshUpdateState();
}

initialize().catch(error => {
  $('login-button').hidden = true;
  $('login-error').hidden = false;
  $('login-error-message').textContent = errorMessage(error, 'SynthOS 初始化失败，请重新打开应用。');
  $('login-error-action').textContent = '重试';
  $('login-error-action').addEventListener('click', () => location.reload(), { once: true });
});
