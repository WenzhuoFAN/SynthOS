'use strict';

// Keep icons local and construct even dynamic menus with DOM nodes only.
const STROKES = {
  plus: 'M5 12h14M12 5v14',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  book: 'M12 6C10 4 6 3 2 4v15c4-1 8 0 10 2 2-2 6-3 10-2V4c-4-1-8 0-10 2v15',
  blocks: 'M4 4h6v6H4zM4 14h6v6H4zM14 14h6v6h-6zM17 2l4 4-4 4-4-4z',
  sidebar: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2M9 4v16',
  review: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2M15 4v16',
  branch: 'M6 4v12m0 0a2.5 2.5 0 1 0 .1 0M6 16c0-5 11-1 11-8m0 0a2.5 2.5 0 1 0-.1 0',
  folder: 'M3 7q0-2 2-2h5l2 2h7q2 0 2 2v8q0 2-2 2H5q-2 0-2-2z',
  folderAdd: 'M10 19H5q-2 0-2-2V7q0-2 2-2h5l2 2h7q2 0 2 2v3M17 14v7m-3.5-3.5h7',
  monitor: 'M5 4h14q2 0 2 2v8q0 2-2 2H5q-2 0-2-2V6q0-2 2-2M12 16v4m-4 0h8',
  down: 'M6 9l6 6 6-6',
  right: 'M9 6l6 6-6 6',
  left: 'M15 6l-6 6 6 6',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
  user: 'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M4 21a8 6 0 0 1 16 0',
  gear: 'M5 5h14M5 12h14M5 19h14M10 3v4m5 3v4m-6 3v4',
  shield: 'M12 3L4 6v5c0 4 2 7 8 10 6-3 8-6 8-10V6zM9 12l2 2 4-5',
  open: 'M12 4h-6q-2 0-2 2v12q0 2 2 2h12q2 0 2-2v-6M10 14 20 4m-6 0h6v6',
  close: 'M6 6l12 12M6 18 18 6',
  send: 'M12 20V4m-7 7 7-7 7 7',
  terminal: 'M4 6l6 6-6 6m9 0h7',
  table: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2M3 10h18M9 10v10m6-10v10',
  pencil: 'M4 16 16 4q1-1 2 0l2 2q1 1 0 2L8 20l-5 1zM14 6l4 4',
  refresh: 'M20 9a8.5 8.5 0 1 0 0 6m0-11v5h-5',
  file: 'M6 3h8l5 5v13H5V3zM14 3v6h5M9 13h6m-6 4h4',
  undo: 'M8 5l-5 5 5 5M3 10h11a6 6 0 0 1 6 6v3',
  check: 'M4 12l5 5L20 6',
  pin: 'M7 4h10l-1 7 3 4H5l3-4zM12 15v6',
  trash: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  stars: 'M10 4c0 6 3 9 8 9-5 0-8 3-8 8 0-5-3-8-8-8 5 0 8-3 8-9M19 2v6m-3-3h6',
  copy: 'M9 9h11v12H9zM5 15H3V3h11v2',
  archive: 'M3 4h18v5H3zM5 9v11h14V9M10 13h4',
  chat: 'M21 11a9 8 0 0 1-9 8l-3-.4L4 21l1.2-5A9 8 0 1 1 21 11',
  play: 'M6 4l14 8-14 8z',
  pause: 'M8 5v14M16 5v14'
};

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('glyph');
  const stroke = document.createElementNS(svg.namespaceURI, 'path');
  stroke.setAttribute('d', STROKES[name] || STROKES.file);
  svg.append(stroke);
  return svg;
}
function fillIcons(root = document) {
  for (const el of root.querySelectorAll('[data-icon]')) el.replaceChildren(icon(el.dataset.icon));
}

function askUser(title, { detail = '', value, action = '确认', danger = false, max = 2000 } = {}) {
  const dialog = $('input-dialog');
  const field = $('dialog-text');
  if (dialog.open) return Promise.resolve(null);
  $('dialog-title').textContent = title;
  $('dialog-detail').textContent = detail;
  $('dialog-detail').hidden = !detail;
  $('dialog-ok').textContent = action;
  $('dialog-ok').className = 'button small ' + (danger ? 'danger' : 'primary');
  field.hidden = value === undefined;
  field.value = value || '';
  field.required = !field.hidden;
  field.maxLength = max;
  field.setAttribute('aria-label', title);
  dialog.returnValue = '';
  dialog.showModal();
  if (field.hidden) dialog.querySelector('button').focus();
  else { field.focus(); field.select(); }
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok' ?
      (field.hidden ? true : field.value.trim()) : null), { once: true });
  });
}

function createMenu(showError) {
  const panel = $('float-menu');
  let owner;
  function close(focus = false) {
    panel.hidden = true;
    owner?.setAttribute('aria-expanded', 'false');
    if (focus) owner?.focus();
    owner = null;
  }
  function show(anchor, items, point) {
    if (owner === anchor && !point) return close();
    close();
    owner = anchor;
    owner.setAttribute('aria-expanded', 'true');
    panel.replaceChildren();
    for (const item of items) {
      if (!item) { panel.append(element('hr')); continue; }
      const option = button('', 'menu-choice' + (item.danger ? ' caution' : ''), async () => {
        close();
        try { await item.run(); } catch (error) { showError(errorMessage(error)); }
      });
      option.setAttribute('role', 'menuitem');
      option.disabled = !!item.disabled;
      option.title = item.title || '';
      if (item.data) Object.assign(option.dataset, item.data);
      if (item.icon) option.append(icon(item.icon));
      option.append(element('span', '', item.title || item.label));
      if (item.checked) option.append(icon('check'));
      panel.append(option);
    }
    panel.hidden = false;
    const r = anchor.getBoundingClientRect();
    const { width, height } = panel.getBoundingClientRect();
    const x = point?.x ?? Math.min(r.left, r.right - width + 100);
    const y = point?.y ?? (r.bottom + height + 8 > innerHeight ? r.top - height - 5 : r.bottom + 5);
    panel.style.left = Math.max(8, Math.min(innerWidth - width - 8, x)) + 'px';
    panel.style.top = Math.max(8, Math.min(innerHeight - height - 8, y)) + 'px';
    panel.querySelector('button:enabled')?.focus({ preventScroll: true });
  }
  panel.addEventListener('keydown', event => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = [...panel.querySelectorAll('button:enabled')];
    const next = items.indexOf(document.activeElement) + (event.key === 'ArrowUp' ? -1 : 1);
    items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (next + items.length) % items.length]?.focus();
    event.preventDefault();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !panel.hidden) { event.preventDefault(); close(true); }
  });
  document.addEventListener('pointerdown', event => {
    if (!panel.hidden && !panel.contains(event.target) && !owner?.contains(event.target)) close();
  });
  window.addEventListener('resize', () => close());
  return { close, show };
}

function setupCompletions({ api, state, prompt, attach, skills }) {
  const menu = $('completion-menu');
  const commands = [
    ['review', '审查当前变更并按优先级列出问题'],
    ['papers', '批量整理论文，提取字段并导出 Excel'],
    ['scholar', '按关键词检索文献，在浏览器中查看全文'],
    ['compact', '压缩当前对话上下文'],
    ['clear', '开始空白对话，保留原记录']
  ];
  let index = 0, token = 0;
  function close() { token++; menu.hidden = true; menu.replaceChildren(); }
  function highlight() {
    [...menu.children].forEach((item, i) => item.setAttribute('aria-selected', String(i === index)));
    menu.children[index]?.scrollIntoView({ block: 'nearest' });
  }
  async function complete() {
    close();
    if (state().textOnly) return;
    const seq = token;
    const end = prompt.selectionStart;
    const text = prompt.value.slice(0, end);
    const match = /(?:^|\s)@([^\s@]*)$/.exec(text);
    const slash = /^\/([^\s/]*)$/.exec(text);
    if ((!match && !slash) || state().running) return;
    const term = (match || slash)[1];
    let items;
    if (match) {
      const names = await api.searchFiles?.(term, state().localId).catch(() => []);
      items = (names || []).map(name => [name, '引用工作区文件']);
    } else {
      const enabled = await skills();
      items = [...commands.filter(([name]) => !enabled.some(([key]) => key === name)), ...enabled].filter(([name, description]) =>
        (name + ' ' + description).toLowerCase().includes(term.toLowerCase()));
    }
    if (seq !== token || !items.length) return;
    for (const [name, label] of items.slice(0, 30)) {
      const option = button('', 'menu-choice', () => {
        if (match) attach([{ relativePath: name, copied: false }]);
        const value = match ? '' : '/' + name + ' ';
        prompt.setRangeText(value, end - term.length - 1, end, 'end');
        close();
        prompt.focus();
        prompt.dispatchEvent(new Event('input'));
      });
      option.setAttribute('role', 'option');
      option.append(icon(match ? 'file' : 'terminal'), element('span', '', (match ? '' : '/') + name), element('small', '', label));
      menu.append(option);
    }
    index = 0;
    menu.hidden = false;
    highlight();
  }
  prompt.addEventListener('input', complete);
  prompt.addEventListener('keydown', event => {
    if (menu.hidden || event.isComposing) return;
    if (event.key === 'Escape') close();
    else if (['Tab', 'Enter'].includes(event.key) && !event.shiftKey) menu.children[index]?.click();
    else if (['ArrowUp', 'ArrowDown'].includes(event.key)) {
      index = (index + (event.key === 'ArrowUp' ? -1 : 1) + menu.children.length) % menu.children.length;
      highlight();
    } else return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  document.addEventListener('pointerdown', e => { if (e.target !== prompt && !menu.contains(e.target)) close(); });
  return { close };
}
