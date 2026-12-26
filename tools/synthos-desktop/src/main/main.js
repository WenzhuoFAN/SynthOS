'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, Menu, Tray, nativeTheme, shell } = require('electron');
const { attachTray, showWindow } = require('./tray');
const { createKeychain } = require('./keychain');
const { createAuth } = require('./auth');
const { createProxy, createGate } = require('./proxy');
const { MODELS } = require('./policy');
const { createStatus } = require('./status');
const { createThreads } = require('./threads');
const { createResearch } = require('./research');
const { createPaperModel } = require('./paperModel');
const { createGit } = require('./git');
const { resolveCodexPath } = require('./codexHost');
const { DEFAULT_WORKSPACE_DIR_NAME } = require('./workspace');
const { registerIpcHandlers } = require('./ipc');
const { createProjects } = require('./projects');
const { createSettings } = require('./settings');
const { createUpdater } = require('./updater');
const { spawn } = require('node:child_process');

let mainWindow;
let work;
let research;
let status;
let auth;
let quitting = false;
let stopping = false;
let windowTray;
const uiPath = path.join(__dirname, '../ui/index.html');
const uiUrl = pathToFileURL(uiPath).href;
const demoUI = !app.isPackaged && process.env.SYNTHOS_UI_HASH === 'demo';
const smokeUI = !app.isPackaged && process.env.SYNTHOS_UI_SMOKE === '1';
if (smokeUI && process.env.SYNTHOS_UI_SMOKE_DIR) {
  const directory = path.resolve(process.env.SYNTHOS_UI_SMOKE_DIR);
  app.setPath('userData', directory);
  app.setPath('sessionData', directory);
}
const suite = smokeUI && process.env.SYNTHOS_SMOKE_SUITE === '1' ? require('../../scripts/smoke.cjs') : null;
const baseUrl = !app.isPackaged && process.env.SYNTHOS_BASE_URL || 'https://synthos.example.invalid';

function emit(event) {
  if (event.type === 'approval' && !mainWindow && !quitting && app.isReady()) createWindow();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('synthos:event', event);
    if (event.type === 'approval' && !mainWindow.isVisible() && windowTray && !windowTray.tray.isDestroyed()) {
      windowTray.tray.displayBalloon({ title: 'SynthOS', content: '有操作等待你确认，请打开窗口查看。' });
    }
  }
}

async function openExternal(url) {
  if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error('无效的网址');
  await shell.openExternal(url);
}

function setupMenu() {
  const menu = [];
  const shortcut = action => () => emit({ type: 'shortcut', action });
  const newChat = { label: '新对话', accelerator: 'CmdOrCtrl+N', click: shortcut('new-thread') };
  if (process.platform === 'darwin') {
    menu.push({ label: app.name, submenu: [
      { role: 'about', label: '关于 SynthOS' }, { type: 'separator' },
      { label: '设置…', accelerator: 'Cmd+,', click: shortcut('open-settings') }, { type: 'separator' },
      { role: 'hide', label: '隐藏 SynthOS' }, { role: 'hideOthers', label: '隐藏其他' }, { role: 'unhide', label: '全部显示' },
      { type: 'separator' }, { role: 'quit', label: '退出 SynthOS' }
    ] });
    menu.push({ label: '文件', submenu: [newChat] });
  } else {
    menu.push({ label: '文件', submenu: [newChat,
      { label: '设置', accelerator: 'Ctrl+.', click: shortcut('open-settings') },
      { type: 'separator' }, { role: 'quit', label: '退出' }] });
  }
  menu.push({ role: 'editMenu', label: '编辑' });
  menu.push({ label: '工作区', submenu: [
    { label: '切换终端', accelerator: 'CmdOrCtrl+J', click: shortcut('toggle-terminal') },
    { label: '切换侧边栏', accelerator: 'CmdOrCtrl+B', click: shortcut('toggle-sidebar') },
    { label: '切换审查', accelerator: 'CmdOrCtrl+Shift+D', click: shortcut('toggle-review') }
  ] });
  menu.push({ role: 'windowMenu', label: '窗口' });
  if (!app.isPackaged) menu.push({ label: '视图', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }] });
  Menu.setApplicationMenu(Menu.buildFromTemplate(menu));
}

function resolveWindowIcon() {
  if (process.platform !== 'win32') return undefined;
  const candidates = [
    path.join(process.resourcesPath || '', 'icon.ico'),
    path.resolve(__dirname, '../../build/icon.ico')
  ];
  return candidates.find(candidate => fs.existsSync(candidate));
}

function createWindow() {
  if (stopping || quitting) return;
  if (mainWindow) { showWindow(mainWindow); return; }
  const icon = resolveWindowIcon();
  mainWindow = new BrowserWindow({
    width: 1376, height: 868, minWidth: 820, minHeight: 600, title: 'SynthOS', show: !smokeUI,
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 17 } } : {}),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#181818' : '#ffffff',
    autoHideMenuBar: process.platform === 'win32',
    ...(icon ? { icon } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true,
      nodeIntegration: false, webSecurity: true, devTools: !app.isPackaged,
      additionalArguments: !app.isPackaged ? ['--synthos-ui-dev'] : [],
      backgroundThrottling: !smokeUI
    }
  });
  windowTray = attachTray({ platform: process.platform, win: mainWindow, icon, Tray, Menu,
    quit: () => app.quit(), isQuitting: () => stopping || quitting });
  const contents = mainWindow.webContents;
  const navigate = (event, url) => {
    if (url !== uiUrl) event.preventDefault();
  };
  contents.on('will-navigate', navigate);
  contents.on('will-redirect', navigate);
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.session.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'clipboard-sanitized-write'));
  contents.session.setPermissionCheckHandler((_wc, permission) => permission === 'clipboard-sanitized-write');
  mainWindow.on('closed', () => {
    mainWindow = null;
    windowTray = null;
    research?.cancel();
    // No invisible task can continue waiting for approvals after its window closes.
    if (!quitting && process.platform === 'darwin') void work.closeWindow().catch(() => {});
  });
  const loaded = mainWindow.loadFile(uiPath, demoUI ? { hash: 'demo' } : {});
  if (suite) loaded.then(() => suite.run(mainWindow, windowTray)).then(() => {
    if (windowTray) windowTray.menu.getMenuItemById('tray-quit').click();
    else app.quit();
  }).catch(error => {
    console.error(error);
    void work.stop().finally(() => app.exit(1));
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (app.isReady()) createWindow();
  });
  app.whenReady().then(async () => {
    // The development host has Electron's own bundle icon. Installed builds use Info.plist.
    if (!app.isPackaged && process.platform === 'darwin') {
      app.dock.setIcon(path.resolve(__dirname, '../../build/icon-mac.png'));
    }
    const getModels = () => status?.state().models || MODELS;
    const settings = createSettings({ getModels, file: path.join(app.getPath('userData'), 'settings.json') });
    const projects = createProjects({ file: path.join(app.getPath('userData'), 'projects.json'), retainAll: true });
    nativeTheme.themeSource = settings.theme();
    const keychain = createKeychain({ dev: !app.isPackaged, ...(demoUI || smokeUI ? { platform: 'demo' } : {}) });
    if (suite) await suite.configure(keychain);
    auth = createAuth({ baseUrl, keychain, openExternal: suite?.authorize || openExternal, fetchImpl: suite?.fetchImpl });
    status = createStatus({ baseUrl, auth, fetchImpl: suite?.fetchImpl, onChange: data => emit({ type: 'status', ...data }) });
    const gate = createGate(() => ({ concurrency: status.state().concurrency, rpm: status.state().rpm_limit }));
    const git = createGit({ root: path.join(app.getPath('userData'), 'reviews') });
    const defaultWorkspaceRoot = smokeUI && process.env.SYNTHOS_UI_SMOKE_DIR
      ? path.join(path.resolve(process.env.SYNTHOS_UI_SMOKE_DIR), DEFAULT_WORKSPACE_DIR_NAME)
      : path.join(app.getPath('documents'), DEFAULT_WORKSPACE_DIR_NAME);
    const worktreeRoot = path.join(app.getPath('userData'), 'worktrees');
    const openBrowser = smokeUI || demoUI ? suite?.openBrowser : openExternal;
    const proxyFactory = callbacks => createProxy({ upstream: new URL('/v1', baseUrl).href,
      getAccessToken: auth.getAccessToken, gate, ...callbacks,
      onResponse: meta => {
        callbacks.onResponse(meta);
        if (/^claude_(plan_required|model_not_found)$/i.test(meta.code)) status.invalidateModels();
      } });
    const refreshBalance = () => status.refresh({ force: true });
    const offline = async () => { throw new Error('演示环境不联网'); };
    research = createResearch({ getModels, userAgent: 'SynthOS-Desktop/' + app.getVersion(),
      fetchImpl: smokeUI || demoUI ? suite?.fetchLiterature || offline : fetch,
      createModel: onWait => createPaperModel({ proxyFactory, onWait,
        fetchImpl: smokeUI || demoUI ? suite?.fetchExtraction || offline : fetch }),
      onProgress: progress => emit({ type: 'research-progress', progress }), onBilled: refreshBalance });
    work = createThreads({
      openBrowser, proxyFactory,
      root: path.join(app.getPath('userData'), 'threads'), git, defaultWorkspaceRoot,
      getProjects: () => projects.list().map(item => item.path),
      worktreeRoot, projectAllowed: folder => !!projects.find(folder),
      skillsHome: smokeUI ? path.join(app.getPath('userData'), 'home') : app.getPath('home'),
      codexPath: suite?.codexPath || resolveCodexPath({ isPackaged: app.isPackaged }), codexArgs: suite?.codexArgs,
      getModels, getPreferences: settings.get,
      onEvent: emit, onTurnCompleted: refreshBalance,
      onAuthExpired: async () => { await work.stop(); await auth.logout(); }
    });
    auth.on('change', data => {
      emit({ type: 'auth', ...data });
      if (data.loggedIn) {
        research.bind(data.email);
        work.openAccount(data.email);
        void status.refresh().catch(() => {});
      }
      else { research.reset(); status.reset(); void work.stop().catch(() => {}); }
    });
    auth.on('login-url', data => emit({ type: 'login-url', ...data }));
    const updater = createUpdater({
      currentVersion: app.getVersion(), platform: process.platform, arch: process.arch, baseUrl,
      openPath: file => shell.openPath(file),
      spawnDetached: (file, args) => { const child = spawn(file, args, { detached: true, stdio: 'ignore' }); child.unref(); },
      quit: () => app.quit(),
      ...suite?.updater,
      onChange: data => emit({ type: 'update', ...data })
    });
    void updater.cleanup().catch(() => {});
    if (!demoUI && !smokeUI) setTimeout(() => { void updater.check({ silent: true }).catch(() => {}); }, 5000);
    registerIpcHandlers({ getWindow: () => mainWindow, uiUrl, auth, status, work, baseUrl, updater, research, openBrowser,
      historyFetch: smokeUI || demoUI ? suite?.fetchImpl || offline : fetch,
      projects, settings, git, appVersion: app.getVersion(), defaultWorkspaceRoot, worktreeRoot, emit,
      applyTheme: theme => { nativeTheme.themeSource = theme; } });
    setupMenu();
    createWindow();
    void status.start().catch(() => {});
    app.on('activate', createWindow);
  });

  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', event => {
    if (quitting || !work) return;
    event.preventDefault();
    if (stopping) return;
    stopping = true;
    research.reset();
    status.stop();
    work.stop().catch(() => {}).finally(() => { quitting = true; app.quit(); });
  });
}
