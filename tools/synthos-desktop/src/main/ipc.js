'use strict';

const { estimateWorkspaceSize } = require('./snapshot');
const fs = require('node:fs');
const path = require('node:path');
const { READ_ONLY } = require('./policy');
const { resolveRevealTarget, validateWorkspaceRelativePath } = require('./workspace');
const { websiteUrl } = require('./settings');
const { webAddress, needsConfirmation } = require('./browser');
const { openIn, searchFiles, editorChoices } = require('./integration');
const { createWebHistory } = require('./webHistory');
const { createHistorySync } = require('./historySync');

function registerIpcHandlers({ getWindow, uiUrl, auth, status, work, baseUrl, research, openBrowser, historyFetch,
  projects, settings, git, appVersion = '0.0.0', defaultWorkspaceRoot = null, worktreeRoot, applyTheme = () => {}, emit = () => {}, updater = null },
{ ipcMain, dialog, shell } = require('electron')) {
  const requireUpdater = () => { if (!updater) throw new Error('更新服务不可用'); return updater; };
  const webHistory = createWebHistory({ baseUrl, auth, openBrowser, fetchImpl: historyFetch });
  work.setHistorySync?.(createHistorySync({ upload: webHistory.upload,
    onChange: state => emit({ type: 'history-sync', ...state }) }));
  const projectsView = () => {
    const state = work.state();
    return { projects: projects ? projects.list().map(p => ({
      ...p, git: fs.existsSync(path.join(p.path, '.git'))
    })) : [], activePath: state.project || null, threads: work.list() };
  };
  const projectsChanged = () => { const view = projectsView(); emit({ type: 'projects', ...view }); return view; };
  const defaultRoot = () => settings.get().defaultWorkspaceRoot || defaultWorkspaceRoot;
  const appInfo = () => {
    const prefs = settings.get();
    return { version: appVersion, platform: process.platform, defaultWorkspaceRoot: prefs.defaultWorkspaceRoot || defaultWorkspaceRoot,
      worktreeRoot: prefs.worktreeRoot || worktreeRoot, prefs, readOnly: READ_ONLY, theme: prefs.theme,
      editors: editorChoices().map(({ id, name }) => ({ id, name })) };
  };
  async function ensureSize(folder) {
    if ((await git.info(folder)).git) return;
    const size = await estimateWorkspaceSize(folder);
    if (size.exceedsLimit) throw new Error(`工作区超过快照限制（${size.limitLabel}），请改选更小的子文件夹`);
  }
  async function openFolder(folder) {
    const error = await shell.openPath(folder);
    if (error) throw new Error('无法打开文件夹');
    return true;
  }

  async function requireLogin() {
    const user = await auth.state();
    if (!user.loggedIn) {
      throw Object.assign(new Error('请先登录 SynthOS'), { code: 'INVALID_DESKTOP_TOKEN' });
    }
    work.openAccount(user.email);
    research?.bind(user.email);
  }
  function knownProject(folder) {
    if (folder === null) return null;
    const entry = projects.find(folder);
    if (!entry) throw new Error('该项目不在列表中');
    return entry.path;
  }
  function workingDirectory(id) {
    const state = work.state(id);
    if (state.textOnly) throw new Error('纯对话不支持工作区操作');
    if (state.readOnly) throw new Error('旧版对话仅供查看，请重新添加原项目文件夹');
    return state.workspace;
  }
  function skillDirectory(id) {
    const state = work.state(id);
    return state.readOnly || state.textOnly ? null : state.workspace;
  }
  async function researchDialog(method, options) {
    const generation = research.revision();
    const result = await dialog[method](getWindow(), options);
    if (generation !== research.revision()) throw new Error('登录状态已变化，请重新操作');
    return result;
  }
  async function confirmResearch(message, detail, action) {
    const { response } = await researchDialog('showMessageBox', { type: 'question', message, detail,
      buttons: [action, '取消'], defaultId: 1, cancelId: 1, noLink: true });
    return response === 0;
  }
  async function openConfirmedLink(href, hint) {
    const allowed = await confirmResearch('在默认浏览器中打开 ' + new URL(href).host + '？',
      href + '\n\n' + hint, '打开浏览器');
    if (!allowed) return false;
    try { await openBrowser(href); }
    catch { throw new Error('无法打开网址，请检查系统默认浏览器设置'); }
    return true;
  }

  const handlers = {
    authState: () => auth.state(),
    login: () => auth.login(),
    async logout() {
      research?.reset();
      await work.stop();
      return auth.logout();
    },
    getStatus: () => status.state(),
    getResearch: () => research.state(),
    async dropPapers(paths) {
      const invalid = () => new Error('请拖入本地 PDF 文件，或一个包含论文的文件夹');
      if (!Array.isArray(paths) || !paths.length || paths.length > 200 ||
          paths.some(file => typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0'))) throw invalid();
      const revision = research.revision();
      const stats = await Promise.all(paths.map(file => fs.promises.lstat(file)));
      if (revision !== research.revision()) throw new Error('登录状态已变化，请重新操作');
      if (paths.length === 1 && stats[0].isDirectory() && !stats[0].isSymbolicLink()) {
        if (!await confirmResearch('读取这个文件夹和子文件夹中的 PDF？', paths[0] + '\n仅在本机读取，不修改原文件。', '读取论文')) return research.state();
        return research.add({ folder: paths[0] });
      }
      if (stats.some((stat, i) => !stat.isFile() || stat.isSymbolicLink() || !/\.pdf$/i.test(paths[i]))) throw invalid();
      return research.add({ paths });
    },
    getPaperPage: (id, page) => research.page(id, page),
    revealPaper(id) {
      const file = research.sourcePath(id);
      if (!fs.existsSync(file) || fs.realpathSync(file) !== file) throw new Error('原文件已移动或路径发生变化');
      shell.showItemInFolder(file);
    },
    async addPapers({ source, localId, files }) {
      if (source === 'workspace' || source === 'attachments') {
        return work.exclusive(localId, row => {
          if (source === 'workspace') return research.add({ folder: row.workspace });
          if (!Array.isArray(files) || !files.length || files.length > 200 ||
              files.some(file => typeof file !== 'string' || !/\.pdf$/i.test(file))) throw new Error('请选择 PDF 附件');
          return research.add({ paths: files.map(file => validateWorkspaceRelativePath(row.workspace, file).absPath) });
        });
      }
      if (!['files', 'folder'].includes(source)) throw new Error('无效的文件来源');
      const folder = source === 'folder';
      const result = await researchDialog('showOpenDialog', folder
        ? { title: '选择论文文件夹（含子文件夹）', properties: ['openDirectory'] }
        : { title: '选择 PDF 论文', properties: ['openFile', 'multiSelections'], filters: [{ name: 'PDF', extensions: ['pdf'] }] });
      if (result.canceled || !result.filePaths.length) return research.state();
      return research.add(folder ? { folder: result.filePaths[0] } : { paths: result.filePaths });
    },
    clearPapers: ids => research.clear(ids),
    cancelResearch: () => research.cancel(),
    extractPapers: options => research.extract(options, ({ count, duplicates, chars, model, labels, truncated }) =>
      confirmResearch('将 ' + count + ' 篇论文的文字发送给 ' + model + '？',
        '将发送约 ' + chars.toLocaleString() + ' 个字符，提取' + labels.join('、') + '。' +
        (duplicates ? '另有 ' + duplicates + ' 份相同副本共用结果，无需单独请求。' : '') +
        (truncated ? '其中 ' + truncated + ' 篇仅发送截取的片段。' : '') +
        '\n将按当前账号计费，可能消耗套餐额度或按量余额。请确认可以分享这些论文的内容。', '确认并提取')),
    searchLiterature: options => research.search(options),
    openLiterature: options => openConfirmedLink(research.destination(options),
      '如需机构授权，请在浏览器中自行登录。下载后可返回选择 PDF，SynthOS 不读取浏览器账号。'),
    openMessageLink({ localId, turnId, itemId, href }) {
      const url = webAddress(href);
      if (needsConfirmation(url) || !work.hasMessageLink(localId, turnId, itemId, href)) throw new Error('对话链接不可用');
      return openConfirmedLink(url.href, '此链接来自 AI 回复，请核对网址。登录请在浏览器中完成，不要在对话中发送密码。');
    },
    async exportResearch(selection) {
      const result = await researchDialog('showSaveDialog', { title: '导出文献表格',
        defaultPath: '文献整理-' + new Date().toISOString().slice(0, 10) + '.xlsx',
        filters: [{ name: 'Excel 工作簿', extensions: ['xlsx'] }] });
      if (result.canceled || !result.filePath) return research.state();
      const file = path.extname(result.filePath) ? result.filePath : result.filePath + '.xlsx';
      return research.save(selection, file);
    },
    revealResearch() {
      const output = research.reveal();
      if (!output || !fs.existsSync(output)) throw new Error('找不到已导出的表格');
      shell.showItemInFolder(output);
    },
    // On send/stop the renderer already has the event log. Return just
    // that thread's state, even if the user has since switched tabs.
    getWorkState: id => id ? work.state(id) : work.ensureDefaultWorkspace(),
    scanLegacy: () => work.scanLegacy(),
    getWebHistory: options => {
      if (options == null) work.resumeSync?.();
      return webHistory.read(options);
    },
    openWebChat: id => webHistory.open(id),
    importLegacy: tokens => work.importLegacy(tokens),
    async pickWorkspace() {
      const result = await dialog.showOpenDialog(getWindow(), { properties: ['openDirectory'], title: '选择工作文件夹' });
      if (result.canceled) return work.state();
      const chosen = result.filePaths[0];
      await ensureSize(chosen);
      const state = work.setWorkspace(chosen);
      projects?.touch(state.project || chosen);
      projectsChanged();
      return state.readOnly ? { ...state, ...work.state(state.localId) } : state;
    },
    async useDefaultWorkspace() {
      const state = work.useDefaultWorkspace();
      projectsChanged();
      return state;
    },
    getAppInfo: () => appInfo(),
    updateSettings(patch) {
      const next = settings.update(patch);
      applyTheme(next.theme);
      if (patch.cleanupMerged) void work.cleanup().catch(() => {});
      return appInfo();
    },
    async chooseFolder(key) {
      if (!['defaultWorkspaceRoot', 'worktreeRoot'].includes(key)) throw new Error('无效的目录设置');
      const result = await dialog.showOpenDialog(getWindow(), { properties: ['openDirectory', 'createDirectory'], title: '选择存放目录' });
      if (!result.canceled) settings.setFolder(key, result.filePaths[0]);
      return appInfo();
    },
    async openWorktreeRoot() {
      const folder = settings.get().worktreeRoot || worktreeRoot;
      fs.mkdirSync(folder, { recursive: true });
      return openFolder(folder);
    },
    listSkills: id => work.skills().list(skillDirectory(id)),
    readSkill: (id, key) => work.skills().read(skillDirectory(id), key),
    toggleSkill: (id, key, enabled) => work.skills().toggle(skillDirectory(id), key, enabled),
    createSkill: (id, input) => work.exclusive(id, row => work.skills().create(row.workspace, input)),
    async revealSkill(id, key) {
      const item = await work.skills().read(skillDirectory(id), key);
      shell.showItemInFolder(item.path);
    },
    getAutomations: () => work.automations().state(),
    createAutomation: job => work.automations().create({ ...job, project: knownProject(job.project) }),
    async automationAction(id, action) {
      const tasks = work.automations();
      if (action === 'run') await tasks.runNow(id);
      else if (action === 'pause' || action === 'resume') tasks.pause(id, action === 'pause');
      else if (action === 'dismiss') tasks.dismiss(id);
      else if (action === 'delete') tasks.remove(id);
      else throw new Error('无效的任务操作');
      return tasks.state();
    },
    getUpdateState: () => requireUpdater().state(),
    checkForUpdates: () => requireUpdater().check({ silent: false }),
    downloadUpdate: () => requireUpdater().download(),
    cancelUpdate: () => requireUpdater().cancel(),
    installUpdate: () => requireUpdater().install(),
    setTheme(theme) {
      if (!settings) throw new Error('设置不可用');
      applyTheme(settings.setTheme(theme));
      return appInfo();
    },
    getProjects: () => projectsView(),
    selectThread: id => work.select(id),
    threadAction: (id, name, value) => work.action(id, name, value),
    runTerminal: (id, text, confirmed) => work.runTerminal(id, text, confirmed === true),
    stopTerminal: id => work.stopTerminal(id),
    async createThread({ project, mode }) {
      const folder = knownProject(project);
      if (mode === 'chat' && !folder) return work.create(null, { textOnly: true });
      if (mode === 'worktree') return work.isolated(folder);
      if (mode !== 'local') throw new Error('无效的执行模式');
      if (folder) await ensureSize(folder);
      return work.create(folder);
    },
    setEffort: (value, id) => work.setEffort(value, id),
    compact: id => work.compact(id),
    searchFiles: (query, id) => searchFiles(workingDirectory(id), query),
    repoInfo(id) {
      const state = work.state(id);
      return state.readOnly || state.textOnly ? { git: false } : git.info(state.workspace);
    },
    review: query => work.review(query),
    gitChange: query => work.change(query),
    async openIn(target, folder) {
      const dir = folder === undefined ? workingDirectory() : knownProject(folder) || defaultRoot();
      if (!dir || !fs.existsSync(dir)) throw new Error('工作文件夹不存在');
      if (target === 'folder') return openFolder(dir);
      await openIn(target, dir);
      return true;
    },
    async selectProject(folder) {
      const entry = projects?.find(folder);
      if (!entry) throw new Error('该项目不在列表中');
      if (!fs.existsSync(entry.path)) {
        projects.remove(entry.path);
        projectsChanged();
        throw new Error('文件夹已不存在，已从项目列表移除');
      }
      await ensureSize(entry.path);
      const state = work.setWorkspace(entry.path);
      projects.touch(entry.path);
      projectsChanged();
      return state;
    },
    async removeProject(folder) {
      const entry = projects?.find(folder);
      if (!entry) throw new Error('该项目不在列表中');
      const state = work.state();
      if (work.list().some(t => t.project === entry.path && (t.running || t.terminal))) throw new Error('请先停止此项目中的任务');
      if (state.project === entry.path) work.useDefaultWorkspace();
      projects.remove(entry.path);
      return projectsChanged();
    },
    async revealProject(folder = null) {
      if (folder === null || folder === undefined) {
        let workspace = workingDirectory();
        if (!workspace) {
          ({ workspace } = work.ensureDefaultWorkspace());
        }
        if (!workspace) throw new Error('请先选择工作文件夹');
        return openFolder(workspace);
      }
      const entry = projects?.find(folder);
      if (!entry) throw new Error('该项目不在列表中');
      if (!fs.existsSync(entry.path)) throw new Error('文件夹已不存在');
      return openFolder(entry.path);
    },
    async openDefaultWorkspaceRoot() {
      const folder = defaultRoot();
      fs.mkdirSync(folder, { recursive: true });
      return openFolder(folder);
    },
    async pickFiles() {
      const result = await dialog.showOpenDialog(getWindow(), {
        properties: ['openFile', 'multiSelections'],
        title: '添加文件到当前工作区'
      });
      if (result.canceled || !result.filePaths.length) {
        return { canceled: true, files: [], state: work.state() };
      }
      const imported = await work.importFiles(result.filePaths);
      return { canceled: false, ...imported };
    },
    async importFiles(filePaths) {
      if (!Array.isArray(filePaths)) throw new Error('无效的文件列表');
      return work.importFiles(filePaths);
    },
    async revealFile(relativePath) {
      let workspace = workingDirectory();
      if (!workspace && typeof work.ensureDefaultWorkspace === 'function') {
        ({ workspace } = work.ensureDefaultWorkspace());
      }
      if (!workspace) throw new Error('请先选择工作文件夹');
      if (typeof relativePath === 'string' && relativePath.trim()) {
        const target = resolveRevealTarget(workspace, relativePath);
        shell.showItemInFolder(target);
        return true;
      }
      const error = await shell.openPath(workspace);
      if (error) throw new Error('无法打开工作文件夹');
      return true;
    },
    setModel: (model, id) => work.setModel(model, id),
    setPermissionMode: (mode, id) => work.setPermissionMode(mode, id),
    send: input => work.send(input, input.localId),
    interrupt: id => work.interrupt(id),
    newThread: () => work.newThread(),
    approve: input => work.approve(input),
    undo: (turnId, id) => work.undo(turnId, id),
    async openWorkspace() {
      let workspace = workingDirectory();
      if (!workspace) {
        ({ workspace } = work.ensureDefaultWorkspace());
      }
      if (!workspace) throw new Error('请先选择工作文件夹');
      const error = await shell.openPath(workspace);
      if (error) throw new Error('无法打开工作文件夹');
      return true;
    },
    async openWebsite(path = '/') {
      await shell.openExternal(websiteUrl(baseUrl, path));
      return true;
    }
  };

  const publicMethods = new Set(['authState', 'login', 'logout', 'getStatus', 'getAppInfo',
    'openWebsite', 'getUpdateState', 'checkForUpdates', 'downloadUpdate', 'cancelUpdate', 'installUpdate']);
  for (const [method, handler] of Object.entries(handlers)) {
    ipcMain.handle('synthos:' + method, async (event, ...args) => {
      try {
        if (event.sender !== getWindow()?.webContents || event.senderFrame?.url !== uiUrl ||
          event.senderFrame !== event.sender.mainFrame) throw new Error('无效的请求来源');
        if (!publicMethods.has(method)) await requireLogin();
        return { ok: true, value: await handler(...args) };
      } catch (error) {
        return { ok: false, error: { code: typeof error.code === 'string' ? error.code : 'OPERATION_FAILED',
          message: error.message || '操作失败，请重试' } };
      }
    });
  }
}

module.exports = { registerIpcHandlers };
