'use strict';

window.createSynthosDemo = function createSynthosDemo(options = {}) {
  const listeners = new Set();
  const timers = new Set();
  const models = ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.1-terra', 'gpt-6-luna'];
  const account = 'demo@synthos.example';
  const defaultWorkspaceRoot = '/Users/demo/Documents/SynthOS Workspace';
  const defaultWorkspace = defaultWorkspaceRoot + '/session-20261219-090000';
  const customWorkspace = '/Users/demo/Documents/项目资料';
  const websiteAllowlist = new Set([
    '/',
    '/?settings=billing',
    '/?settings=import_data',
    '/?settings=personalization'
  ]);

  const permissionModes = new Set(['ask', 'auto', 'full']);
  let loggedIn = options.initialLoggedIn !== false;
  let thread = 1;
  let sequence = 0;
  let active = null;
  let selectedModel = models[0];
  let permissionMode = 'ask';
  let selectedWorkspace = defaultWorkspace;
  let workspaceMode = 'default';
  let activePath = null;
  let theme = 'system';
  let replayed = false;

  let projects = [
    { path: customWorkspace, name: '项目资料', lastUsedAt: Date.now() - 3600 * 1000, missing: false },
    { path: '/Users/demo/Documents/Q4财务汇总', name: 'Q4财务汇总', lastUsedAt: Date.now() - 86400 * 1000, missing: false },
    { path: '/Users/demo/Desktop/已归档旧目录', name: '已归档旧目录', lastUsedAt: Date.now() - 7 * 86400 * 1000, missing: true }
  ];

  const updateTimers = new Set();
  const updateTotalBytes = Math.round(287.1 * 1024 * 1024);
  let updateState = {
    status: 'available',
    currentVersion: '0.3.2',
    latestVersion: '0.3.3',
    fileName: 'SynthOS-0.3.3-arm64.dmg',
    progress: null,
    action: 'open',
    error: null,
    checkedAt: Date.now()
  };

  const appInfo = () => ({
    version: '0.3.2',
    platform: 'darwin',
    defaultWorkspaceRoot,
    theme
  });
  const updatePayload = () => ({
    ...updateState,
    progress: updateState.progress ? { ...updateState.progress } : null,
    error: updateState.error ? { ...updateState.error } : null
  });
  const projectsPayload = () => ({
    projects: projects.map(item => ({ ...item })),
    activePath
  });
  const state = () => {
    const activeProject = projects.find(item => item.path === activePath);
    return {
      workspace: selectedWorkspace,
      workspaceMode,
      workspaceLabel: workspaceMode === 'default' ? '默认工作区' : (activeProject?.name || '项目资料'),
      model: selectedModel,
      models: [...models],
      permissionMode,
      running: !!active,
      threadId: 'demo-thread-' + thread
    };
  };
  const status = () => ({
    email: account,
    developer_enabled: true,
    plan: 'plus',
    billing_mode: 'subscription',
    remaining_percent: 55,
    rpm_limit: 20,
    concurrency: 2,
    connection: 'ok'
  });
  const auth = () => ({ loggedIn, email: loggedIn ? account : null });
  const emit = (type, fields = {}) => { for (const cb of listeners) cb({ type, ...fields }); };
  const later = (delay, action) => {
    const timer = setTimeout(() => { timers.delete(timer); action(); }, delay);
    timers.add(timer);
    return timer;
  };
  function clearUpdateTimers() {
    for (const timer of updateTimers) clearTimeout(timer);
    updateTimers.clear();
  }
  function laterUpdate(delay, action) {
    const timer = setTimeout(() => { updateTimers.delete(timer); action(); }, delay);
    updateTimers.add(timer);
    return timer;
  }
  function setUpdate(patch) {
    updateState = { ...updateState, ...patch };
    const payload = updatePayload();
    emit('update', payload);
    return payload;
  }
  function clearTimers() {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    clearUpdateTimers();
  }

  function finish(turn, decision) {
    if (active !== turn) return;
    active = null;
    emit('approval-resolved', { requestId: turn.requestId });
    emit('command', { turnId: turn.id, itemId: 'command', command: 'rm -rf .report-cache', cwd: selectedWorkspace,
      status: decision === 'accept' ? 'completed' : 'declined', exitCode: decision === 'accept' ? 0 : undefined });
    if (decision === 'accept') emit('command-output', { turnId: turn.id, itemId: 'command', delta: '已清理临时缓存。\n' });
    const changes = [{ path: '文件清单.md', kind: 'add', diff: '@@ -0,0 +1,3 @@\n+# 文件清单\n+- PDF 文档：12 个\n+- 表格文件：5 个' }];
    emit('file-change', { turnId: turn.id, itemId: 'file', status: 'completed', changes });
    emit('error', { turnId: turn.id, code: 'RATE_LIMITED', message: '已达套餐每分钟请求上限，约 30 秒后自动继续', retrying: true });
    emit('usage', { turnId: turn.id, inputTokens: 1248, outputTokens: 386 });
    emit('turn-completed', {
      turnId: turn.id, status: 'completed',
      changed: { added: ['文件清单.md', 'PDF/'], modified: ['清单备注.txt'], deleted: [] },
      undoable: true, workspace: selectedWorkspace, workspaceMode
    });
    emit('status', status());
  }

  function start(text, attachments = []) {
    if (active) throw new Error('请等待当前任务完成');
    const id = 'demo-turn-' + (++sequence);
    const turn = { id, requestId: 'demo-approval-' + sequence };
    active = turn;
    emit('turn-started', { turnId: id, text, attachments });
    later(180, () => {
      emit('agent-delta', { turnId: id, itemId: 'message', delta: '我已检查当前工作区。' });
    });
    later(350, () => {
      emit('agent-message', { turnId: id, itemId: 'message', text: '我已检查当前工作区，将按类型整理文档，并生成 **文件清单.md**。' });
      emit('command', { turnId: id, itemId: 'command', command: 'rm -rf .report-cache', cwd: selectedWorkspace, status: 'running' });
      emit('approval', { requestId: turn.requestId, kind: 'command', turnId: id, itemId: 'command',
        command: 'rm -rf .report-cache', cwd: selectedWorkspace, danger: true, reason: '清理本次整理任务生成的临时缓存。' });
    });
    later(1050, () => finish(turn, 'accept'));
    return { turnId: id };
  }

  return {
    platform: 'darwin',
    getAppInfo: async () => appInfo(),
    setTheme: async nextTheme => {
      if (['system', 'light', 'dark'].includes(nextTheme)) theme = nextTheme;
      return appInfo();
    },
    getUpdateState: async () => updatePayload(),
    checkForUpdates: async () => {
      clearUpdateTimers();
      setUpdate({ status: 'checking', progress: null, error: null });
      return new Promise(resolve => {
        laterUpdate(350, () => {
          resolve(setUpdate({
            status: 'available',
            currentVersion: '0.3.2',
            latestVersion: '0.3.3',
            fileName: 'SynthOS-0.3.3-arm64.dmg',
            progress: null,
            action: 'open',
            error: null,
            checkedAt: Date.now()
          }));
        });
      });
    },
    downloadUpdate: async () => {
      clearUpdateTimers();
      const started = setUpdate({
        status: 'downloading',
        currentVersion: '0.3.2',
        latestVersion: '0.3.3',
        fileName: 'SynthOS-0.3.3-arm64.dmg',
        progress: { percent: 0, transferred: 0, total: updateTotalBytes },
        action: 'open',
        error: null
      });
      const steps = 12;
      for (let step = 1; step <= steps; step++) {
        laterUpdate(step * 250, () => {
          const percent = Math.round((step / steps) * 100);
          const transferred = Math.round((updateTotalBytes * step) / steps);
          setUpdate({
            status: 'downloading',
            progress: { percent, transferred, total: updateTotalBytes }
          });
        });
      }
      laterUpdate((steps + 1) * 250, () => {
        setUpdate({ status: 'verifying', progress: null });
      });
      laterUpdate((steps + 1) * 250 + 500, () => {
        setUpdate({ status: 'ready', progress: null, action: 'open', error: null });
      });
      return started;
    },
    cancelUpdate: async () => {
      clearUpdateTimers();
      return setUpdate({ status: 'available', progress: null, error: null });
    },
    installUpdate: async () => true,
    getProjects: async () => projectsPayload(),
    selectProject: async projectPath => {
      const target = projects.find(item => item.path === projectPath);
      if (!target || target.missing) throw new Error('所选文件夹已不存在');
      target.lastUsedAt = Date.now();
      selectedWorkspace = target.path;
      workspaceMode = 'custom';
      activePath = target.path;
      emit('projects', projectsPayload());
      return state();
    },
    removeProject: async projectPath => {
      projects = projects.filter(item => item.path !== projectPath);
      if (activePath === projectPath) {
        activePath = null;
        selectedWorkspace = defaultWorkspace;
        workspaceMode = 'default';
      }
      const payload = projectsPayload();
      emit('projects', payload);
      return payload;
    },
    revealProject: async () => true,
    openDefaultWorkspaceRoot: async () => true,
    authState: async () => auth(),
    login: async () => { loggedIn = true; emit('auth', auth()); return { email: account }; },
    logout: async () => { clearTimers(); active = null; loggedIn = false; emit('auth', auth()); return true; },
    getStatus: async () => status(),
    getWorkState: async () => state(),
    pickWorkspace: async () => {
      const existing = projects.find(item => item.path === customWorkspace);
      if (existing) {
        existing.lastUsedAt = Date.now();
        existing.missing = false;
      } else {
        projects.unshift({ path: customWorkspace, name: '项目资料', lastUsedAt: Date.now(), missing: false });
      }
      selectedWorkspace = customWorkspace;
      workspaceMode = 'custom';
      activePath = customWorkspace;
      emit('projects', projectsPayload());
      return state();
    },
    useDefaultWorkspace: async () => {
      selectedWorkspace = defaultWorkspace;
      workspaceMode = 'default';
      activePath = null;
      emit('projects', projectsPayload());
      return state();
    },
    pickFiles: async () => ({
      canceled: false,
      files: [{ name: '销售明细.xlsx', relativePath: '销售明细.xlsx', size: 12800, copied: true }],
      state: state()
    }),
    importFiles: async paths => ({
      files: (paths || []).map(p => {
        const name = String(p).split(/[\\/]/).pop() || 'file';
        return { name, relativePath: name, size: 1024, copied: true };
      }),
      state: state()
    }),
    revealFile: async () => true,
    getPathForFile: file => file?.name || '',
    setModel: async id => { if (models.includes(id)) selectedModel = id; return state(); },
    setPermissionMode: async mode => {
      if (!permissionModes.has(mode)) throw new Error('无效的权限模式');
      permissionMode = mode;
      return state();
    },
    send: async ({ text, attachments }) => start(text, attachments || []),
    interrupt: async () => {
      clearTimers();
      const turn = active;
      if (turn) {
        active = null;
        emit('approval-resolved', { requestId: turn.requestId });
        emit('turn-completed', {
          turnId: turn.id, status: 'interrupted',
          changed: { added: [], modified: [], deleted: [] },
          undoable: false, workspace: selectedWorkspace, workspaceMode
        });
      }
      return true;
    },
    newThread: async () => { clearTimers(); active = null; thread++; return true; },
    approve: async ({ requestId, decision }) => {
      if (active?.requestId !== requestId) throw new Error('该审批已结束');
      finish(active, decision);
      return true;
    },
    undo: async () => ({ restored: true, conflicts: [] }),
    openWorkspace: async () => true,
    openWebsite: async (webPath = '/') => {
      if (!websiteAllowlist.has(webPath)) throw new Error('无效的网址');
      return true;
    },
    onEvent(cb) {
      listeners.add(cb);
      if (!replayed && loggedIn) {
        replayed = true;
        later(450, () => {
          if (loggedIn && listeners.size) start('把这个文件夹里的文件按类型分类整理，并生成一份文件清单。');
        });
      }
      return () => { listeners.delete(cb); if (!listeners.size) clearTimers(); };
    }
  };
};
