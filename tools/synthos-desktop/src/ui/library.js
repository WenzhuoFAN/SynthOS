'use strict';

function setupLibrary({ api, state, projects, showToast, navigate, closeMenus, review, research, webHistory }) {
  let current = null;
  let version = 0;
  let items = [];
  let filter = 'all';
  let tasks = { jobs: [], queue: [] };
  const date = value => value ? new Date(value).toLocaleString([], {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
  }) : '';
  const option = (name, value) => new Option(name, value);

  function empty(list, text, name) {
    const note = element('div', 'library-empty');
    note.append(icon(name), element('span', '', text));
    list.append(note);
  }
  function rowInfo(title, description, symbol) {
    const info = element('div', 'library-info');
    info.append(element('strong', '', title), element('span', '', description));
    const badge = element('div', 'library-icon');
    badge.append(icon(symbol));
    return [badge, info];
  }

  async function shortcuts() {
    if (!api.listSkills || !state().localId) return [];
    try {
      const entries = await api.listSkills(state().localId);
      return entries.filter(s => s.available).map(s => [s.name, s.description]);
    } catch { return []; }
  }

  function renderSkills() {
    const list = $('skill-list');
    list.replaceChildren();
    const term = $('find-skill').value.toLowerCase();
    for (const skill of items) {
      if (filter !== 'all' && filter !== skill.scope) continue;
      if (!(skill.name + ' ' + skill.description).toLowerCase().includes(term)) continue;
      const card = element('article', 'library-row skill-row');
      const [badge, info] = rowInfo('/' + skill.name, skill.description, 'blocks');
      const tag = element('small', 'scope-tag', skill.scope === 'project' ? '项目' : '个人');
      if (skill.enabled && !skill.available) tag.textContent = '同名技能已覆盖';
      const details = element('details', 'skill-detail');
      const summary = element('summary');
      const text = element('pre', 'skill-source');
      const reveal = button('显示文件', 'secondary small', async () => {
        try { await api.revealSkill(state().localId, skill.id); }
        catch (error) { showToast(errorMessage(error)); }
      });
      const location = element('div', 'skill-location');
      location.append(element('code', '', skill.path), reveal);
      summary.append(badge, info, tag, icon('down'));
      details.append(summary, text, location);
      details.ontoggle = async () => {
        if (!details.open) return;
        try { text.textContent = (await api.readSkill(state().localId, skill.id)).body; }
        catch (error) { text.textContent = errorMessage(error); }
      };
      const toggle = element('input', 'switch');
      toggle.type = 'checkbox';
      toggle.setAttribute('role', 'switch');
      toggle.checked = skill.enabled;
      toggle.setAttribute('aria-label', '启用 /' + skill.name);
      toggle.onchange = async () => {
        toggle.disabled = true;
        const seq = ++version;
        try {
          const updated = await api.toggleSkill(state().localId, skill.id, toggle.checked);
          if (seq !== version) return;
          items = updated;
          renderSkills();
        } catch (error) { showToast(errorMessage(error)); toggle.checked = !toggle.checked; }
        finally { toggle.disabled = false; }
      };
      card.append(details, toggle);
      list.append(card);
    }
    if (!list.children.length) empty(list, items.length ? '没有匹配的技能' : '新建技能，或将 SKILL.md 放入技能目录', 'blocks');
    list.append(element('p', 'library-note', '扫描 ~/.synthos/skills、~/.codex/skills 及项目中的 .synthos/skills、.codex/skills、.agents/skills。'));
  }

  function taskControl(action, label, id, symbol) {
    const btn = button(symbol ? '' : label, symbol ? 'tool' : 'secondary small', async () => {
      if (action === 'delete' && !await askUser('删除自动化？', { action: '删除', danger: true,
        detail: '后续计划将取消，已生成的对话和审查结果会保留。' })) return;
      try {
        if (action === 'open') {
          if (!id) return;
          await navigate(() => api.selectThread(id));
          if (state().localId === id) review.toggle(true);
        } else {
          btn.disabled = true;
          await api.automationAction(id, action);
        }
      } catch (error) { showToast(errorMessage(error)); }
      finally { btn.disabled = false; }
    });
    btn.dataset.job = action;
    if (symbol) btn.append(icon(symbol));
    btn.title = label;
    btn.setAttribute('aria-label', label);
    return btn;
  }
  function renderTasks() {
    const list = $('job-list'), queue = $('queue-list');
    list.replaceChildren();
    queue.replaceChildren();
    $('queue-count').textContent = tasks.queue.length;
    for (const job of tasks.jobs) {
      const row = element('article', 'library-row job-row');
      const frequency = { daily: '每天', weekly: '每周', hourly: '每小时', once: '仅一次' }[job.frequency];
      const status = job.running ? '正在运行' : !job.nextAt ? '计划已结束' : job.paused ? '已暂停' : date(job.nextAt);
      const [badge, info] = rowInfo(job.name, [basename(job.project) || '默认工作区', frequency, status].join(' · '), 'clock');
      info.append(element('p', 'job-prompt', job.prompt));
      info.title = job.prompt;
      const run = taskControl('run', '立即运行', job.id);
      run.disabled = job.running;
      row.append(badge, info, run);
      if (job.nextAt) row.append(job.paused ? taskControl('resume', '恢复', job.id, 'play') : taskControl('pause', '暂停', job.id, 'pause'));
      row.append(taskControl('delete', '删除任务', job.id, 'trash'));
      list.append(row);
    }
    for (const item of tasks.queue) {
      const row = element('article', 'library-row queue-entry');
      const [badge, info] = rowInfo(item.name, [date(item.finished), STATUS_TEXT[item.status] || '已结束'].join(' · '), 'review');
      if (item.status === 'failed') badge.classList.add('failed');
      info.append(element('p', 'job-result', item.summary));
      info.title = item.summary;
      row.append(badge, info);
      if (item.threadId) row.append(taskControl('open', '查看对话', item.threadId));
      row.append(taskControl('dismiss', '标为已审查', item.id, 'check'));
      queue.append(row);
    }
    if (!list.children.length) empty(list, '还没有计划任务', 'clock');
    if (!queue.children.length) empty(queue, '执行结果将显示在这里', 'check');
  }
  function sync(data) {
    tasks = data;
    $('automation-count').textContent = tasks.queue.length;
    $('automation-count').hidden = !tasks.queue.length;
    if (data.error) showToast(data.error);
    if (current === 'automations') renderTasks();
  }
  async function refresh() {
    const seq = ++version;
    try {
      if (current === 'web') await webHistory.refresh();
      else if (current === 'research') await research.refresh();
      else if (current === 'skills') {
        const list = await api.listSkills(state().localId);
        if (seq === version) { items = list; renderSkills(); }
      } else {
        const data = await api.getAutomations?.();
        if (data && seq === version) sync(data);
      }
    } catch (error) { if (seq === version) showToast(errorMessage(error)); }
  }
  function page(next, id) {
    closeMenus();
    if (current === 'web' && next !== 'web') webHistory.close();
    current = next;
    version++;
    $('workbench').classList.toggle('in-library', !!next);
    $('library').hidden = !next;
    for (const name of ['automations', 'skills', 'research', 'web']) {
      $(name).classList.toggle('active', name === next);
      $(name + '-page').hidden = name !== next;
    }
    if (!next) return;
    $('library-path').textContent = next === 'web' ? webHistory.account() : state().workspaceLabel || '默认工作区';
    $('library').querySelector('.library-scroll').scrollTop = 0;
    if (next === 'web') return webHistory.show(id);
    void refresh();
  }
  $('library-close').onclick = () => page(null);
  $('automations').onclick = () => page('automations');
  $('skills').onclick = () => page('skills');
  $('research').onclick = () => page('research');
  $('library-refresh').onclick = refresh;
  $('find-skill').oninput = renderSkills;
  $('skill-filters').onclick = event => {
    const item = event.target.closest('[data-filter]');
    if (!item) return;
    filter = item.dataset.filter;
    for (const tab of $('skill-filters').children) tab.setAttribute('aria-checked', String(tab === item));
    renderSkills();
  };
  function beginForm(id) {
    const dialog = $(id + '-dialog');
    $(id + '-form').reset();
    dialog.querySelector('.form-error').textContent = '';
    dialog.showModal();
  }
  $('new-skill').onclick = () => {
    beginForm('skill');
    $('skill-body').value = '请先阅读相关文件，明确目标和约束。\n完成任务后说明改动和验证结果。';
    $('skill-name').focus();
  };
  $('new-automation').onclick = () => {
    beginForm('automation');
    const select = $('automation-project');
    select.replaceChildren(option('默认工作区', ''));
    for (const project of projects().filter(p => !p.missing)) select.add(option(project.name + ' · ' + project.path, project.path));
    select.value = state().project || '';
    const soon = new Date(Date.now() + 3600000);
    $('automation-at').value = new Date(soon.getTime() - soon.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    $('automation-name').focus();
  };
  function submit(name, save) {
    const dialog = $(name + '-dialog');
    dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
    $(name + '-form').onsubmit = async event => {
      event.preventDefault();
      $('save-' + name).disabled = true;
      try {
        await save();
        dialog.close();
        await refresh();
      } catch (error) { dialog.querySelector('.form-error').textContent = errorMessage(error); }
      finally { $('save-' + name).disabled = false; }
    };
  }
  submit('skill', async () => {
    await api.createSkill(state().localId, { scope: $('skill-scope').value, name: $('skill-name').value.trim(),
      description: $('skill-description').value.trim(), body: $('skill-body').value });
    $('find-skill').value = '';
    $('skill-filters').firstElementChild.click();
    void review.refresh();
  });
  submit('automation', () => api.createAutomation({ name: $('automation-name').value, prompt: $('automation-prompt').value,
    project: $('automation-project').value || null, frequency: $('automation-frequency').value,
    at: new Date($('automation-at').value).getTime() }));
  return {
    openWeb: id => page('web', id),
    openResearch({ tab, query }) {
      page('research');
      research.switchTab(tab, query);
    },
    shortcuts, sync, refresh, close: () => page(null), visible: () => !!current,
    reset() {
      research.reset();
      page(null);
      webHistory.reset();
      for (const id of ['automation-dialog', 'skill-dialog']) if ($(id).open) $(id).close();
      items = [];
      $('skill-list').replaceChildren();
      $('job-list').replaceChildren();
      $('queue-list').replaceChildren();
      sync({ jobs: [], queue: [] });
    }
  };
}
