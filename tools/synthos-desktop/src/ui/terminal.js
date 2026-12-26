'use strict';

function setupTerminal({ api, state, showToast, changed }) {
  const drawer = $('terminal-drawer'), input = $('terminal-command'), output = $('terminal-log');
  const tabs = new Map();
  function get(id) {
    if (!tabs.has(id)) tabs.set(id, { history: [], lines: '', draft: '', running: false });
    return tabs.get(id);
  }
  function render() {
    const current = state();
    const tab = get(current.localId);
    $('terminal-path').textContent = current.workspace || '';
    $('terminal-path').title = current.workspace || '';
    output.textContent = tab.lines || '输入命令或查看当前对话的工具输出。';
    output.scrollTop = output.scrollHeight;
    $('terminal-run').hidden = tab.running;
    $('terminal-stop').hidden = !tab.running;
    input.disabled = tab.running;
  }
  function toggle(next = drawer.hidden) {
    drawer.hidden = !next;
    $('terminal-toggle').setAttribute('aria-expanded', String(next));
    if (next) { render(); input.focus(); }
    else $('prompt').focus();
  }
  function handle(event) {
    const id = event.localId;
    const tab = get(id);
    if (event.start) tab.running = true;
    if (event.end) tab.running = false;
    const text = event.start ? '\n$ ' + event.command + '\n' : event.end ?
      (event.stopped ? '\n已停止\n' : '\n退出码 ' + event.exitCode + '\n') : event.delta || '';
    tab.lines = (tab.lines + text).slice(-160000);
    if (id === state().localId && !drawer.hidden) render();
    if (event.end && id === state().localId) changed();
  }
  $('terminal-form').onsubmit = async event => {
    event.preventDefault();
    const id = state().localId;
    const tab = get(id);
    const command = input.value.trim();
    if (!command || tab.running) return;
    if (['clear', 'cls'].includes(command)) {
      tab.lines = tab.draft = input.value = '';
      render();
      return;
    }
    tab.history = [...tab.history.slice(-49), command];
    tab.position = tab.history.length;
    tab.draft = input.value = '';
    try {
      await api.runTerminal(id, command, false).catch(async error => {
        if (error.code !== 'CONFIRM_COMMAND') throw error;
        const ok = await askUser('确认执行高危命令？', { detail: command + '\n终端直接在本机运行，无法用对话快照撤销。',
          danger: true, action: '执行命令' });
        if (ok) return api.runTerminal(id, command, true);
      });
    } catch (error) {
      showToast(errorMessage(error));
      if (state().localId === id) input.value = tab.draft = command;
    } finally {
      if (!drawer.hidden && state().localId === id) input.focus();
    }
  };
  input.oninput = () => { get(state().localId).draft = input.value; };
  input.onkeydown = event => {
    if (!['ArrowUp', 'ArrowDown'].includes(event.key) || event.isComposing) return;
    const tab = get(state().localId);
    if (!tab.history.length) return;
    event.preventDefault();
    tab.position = Math.max(0, Math.min(tab.history.length, tab.position + (event.key === 'ArrowUp' ? -1 : 1)));
    input.value = tab.history[tab.position] || tab.draft;
  };
  $('terminal-toggle').onclick = () => toggle();
  $('terminal-close').onclick = () => toggle(false);
  $('terminal-stop').onclick = () => api.stopTerminal(state().localId).catch(e => showToast(errorMessage(e)));
  $('terminal-clear').onclick = () => { get(state().localId).lines = ''; render(); };
  return { toggle, handle, remove: id => tabs.delete(id),
    select() { input.value = get(state().localId).draft; render(); },
    clear() { tabs.clear(); drawer.hidden = true; $('terminal-toggle').setAttribute('aria-expanded', 'false'); output.replaceChildren(); input.value = ''; }
  };
}
