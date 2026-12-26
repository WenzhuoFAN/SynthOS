'use strict';

function setupPreferences({ api, applyInfo, info, state, showToast, openWebsite }) {
  const keys = ['language', 'defaultOpen', 'fontSize', 'compact', 'model', 'effort', 'permissionMode', 'snapshots', 'cleanupMerged', 'riskCommands'];
  const control = key => $('pref-' + key);
  const tabs = [...document.querySelectorAll('[data-settings-tab]')];
  const locale = setupLocale();
  const labels = new Map(tabs.map(tab => [tab, tab.textContent]));
  const select = name => {
    for (const tab of tabs) {
      const active = tab.dataset.settingsTab === name;
      tab.setAttribute('aria-current', String(active));
      if (active) $('settings-page-title').textContent = labels.get(tab);
    }
    for (const pane of document.querySelectorAll('[data-settings-page]')) pane.hidden = pane.dataset.settingsPage !== name;
    $('settings-dialog').querySelector('.modal-body').scrollTop = 0;
  };
  for (const tab of tabs) tab.onclick = () => select(tab.dataset.settingsTab);
  for (let n = 12; n <= 20; n++) control('fontSize').add(new Option(n + ' px', String(n)));
  control('effort').replaceChildren(...[...$('effort').options].map(option => option.cloneNode(true)));

  function apply(next) {
    $('folder-option').textContent = next.platform === 'darwin' ? '访达' : '资源管理器';
    const prefs = next.prefs;
    if (!prefs) return;
    document.documentElement.style.setProperty('--message', prefs.fontSize + 'px');
    document.documentElement.classList.toggle('compact', prefs.compact);
    $('settings-worktree-root').textContent = next.worktreeRoot;
    $('settings-worktree-root').title = next.worktreeRoot;
    const models = state().models || [];
    if (models.length) control('model').replaceChildren(...models.map(id => new Option(id, id)));
    for (const key of keys) {
      const input = control(key);
      if (input.type === 'checkbox') input.checked = prefs[key];
      else if (key === 'riskCommands') {
        if (document.activeElement !== input) input.value = prefs[key].join('\n');
      } else input.value = prefs[key];
    }
    const list = control('allowCommands');
    if (!list.children.length) {
      for (const command of next.readOnly) {
        const label = element('label');
        const choice = element('input');
        choice.type = 'checkbox';
        choice.value = command;
        label.append(choice, element('code', '', command));
        list.append(label);
      }
    }
    for (const choice of list.querySelectorAll('input')) choice.checked = prefs.allowCommands.includes(choice.value);
    $('open-default').title = { vscode: '在 VS Code 中打开', cursor: '在 Cursor 中打开',
      terminal: '在终端中打开', folder: next.platform === 'darwin' ? '在访达中显示' : '在资源管理器中显示' }[prefs.defaultOpen] || '打开项目';
    locale.apply(prefs.language);
  }

  async function change(key, value) {
    try {
      if (key === 'permissionMode' && value === 'full' && !await askUser('默认允许完全访问？', {
        detail: '新对话将关闭沙箱与审批，可联网或修改工作区外的文件。自动化仍保留高危审批。', action: '全自动放行', danger: true
      })) return apply(info());
      if (key === 'cleanupMerged' && value && !await askUser('开启自动清理？', {
        detail: '已合并的 Worktree 将在空闲时被移除。保留对应分支和对话记录。', action: '开启'
      })) return apply(info());
      applyInfo(await api.updateSettings({ [key]: value }));
    } catch (error) { showToast(errorMessage(error)); apply(info()); }
  }
  for (const key of keys) {
    const input = control(key);
    input.onchange = () => {
      let value = input.type === 'checkbox' ? input.checked : input.value;
      if (['snapshots', 'fontSize'].includes(key)) value = Number(value);
      if (key === 'riskCommands') value = value.split('\n').map(x => x.trim()).filter(Boolean);
      void change(key, value);
    };
  }
  control('allowCommands').onchange = () =>
    change('allowCommands', [...control('allowCommands').querySelectorAll(':checked')].map(el => el.value));
  for (const pick of document.querySelectorAll('[data-folder]')) {
    pick.onclick = async () => {
      try { applyInfo(await api.chooseFolder(pick.dataset.folder)); }
      catch (error) { showToast(errorMessage(error)); }
    };
  }
  $('open-worktree-root').onclick = () => api.openWorktreeRoot().catch(e => showToast(errorMessage(e)));
  $('settings-billing').onclick = () => openWebsite('/?settings=billing');
  function status(data) {
    $('settings-email').textContent = data.email || $('account-email').textContent;
    $('settings-plan').textContent = formatPlanLine(data);
    const details = [];
    if (isWalletPlan(data)) {
      if (data.concurrency) details.push('并发 ' + data.concurrency);
      if (data.rpm_limit) details.push('每分钟 ' + data.rpm_limit + ' 次');
    }
    if (data.lastError) details.push(data.lastError);
    $('settings-quota').textContent = details.join(' · ');
  }
  return { select, apply, status };
}
