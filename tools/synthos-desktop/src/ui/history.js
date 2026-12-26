'use strict';

function setupHistory({ api, showToast }) {
  const dialog = $('legacy-dialog'), scan = $('legacy-scan'), open = $('legacy-open');
  const confirm = $('legacy-confirm'), later = $('legacy-later'), groups = $('legacy-groups');
  const label = (cn, en) => document.documentElement.lang === 'en' ? en : cn;
  let epoch = 0, email = '', pending = [], skipped = 0, selected = [];

  function updateCount() {
    $('legacy-selection').textContent = label('已选 ' + selected.length + ' / ' + pending.length,
      selected.length + ' of ' + pending.length + ' selected');
    confirm.disabled = !selected.length || scan.disabled;
  }

  function show() {
    groups.replaceChildren();
    const byProject = new Map();
    for (const item of pending) {
      if (!byProject.has(item.project)) byProject.set(item.project, []);
      byProject.get(item.project).push(item);
    }
    selected = [];
    $('legacy-email').textContent = email;
    for (const [project, items] of byProject) {
      const block = element('section', 'legacy-group');
      const header = element('label');
      const all = element('input');
      all.type = 'checkbox';
      const name = project ? basename(project) : label('默认工作区', 'Default workspace');
      const title = element('span', 'legacy-project');
      title.append(element('strong', 'project-name', name));
      if (project) title.append(element('small', 'settings-path', project));
      header.append(all, icon('folder'), title, element('span', 'count', items.length));
      block.append(header);
      const boxes = [];
      const update = () => {
        const checked = boxes.filter(input => input.checked).length;
        all.indeterminate = checked > 0 && checked < boxes.length;
        all.checked = checked === boxes.length;
        selected = [...groups.querySelectorAll('.legacy-entry input:checked')].map(input => input.value);
        updateCount();
      };
      all.onchange = () => {
        for (const input of boxes) input.checked = all.checked;
        update();
      };
      for (const item of items) {
        const line = element('label', 'legacy-entry');
        const input = element('input');
        input.type = 'checkbox';
        input.value = item.token;
        input.onchange = update;
        boxes.push(input);
        const date = new Date(item.updatedAt).toLocaleString(document.documentElement.lang,
          { dateStyle: 'medium', timeStyle: 'medium', hour12: false });
        const status = item.archived ? label('已归档 · ', 'Archived · ') : '';
        line.append(input, element('span', '', date),
          element('span', '', status + item.turns + label(' 轮', item.turns === 1 ? ' turn' : ' turns')),
          element('code', '', item.suffix));
        block.append(line);
      }
      groups.append(block);
    }
    $('legacy-problems').hidden = !skipped;
    $('legacy-problems').textContent = label(skipped + ' 条记录未能安全导入。原文件已保留，可以稍后重新扫描。',
      skipped + ' records could not be imported safely. The originals are intact. Try scanning again later.');
    updateCount();
    if (!dialog.open) dialog.showModal();
  }

  function busy(value) {
    scan.disabled = open.disabled = later.disabled = value;
    groups.inert = value;
    confirm.textContent = value ? '正在导入…' : '确认并导入';
    updateCount();
  }

  async function check({ manual = false, importing = false } = {}) {
    if (!email || scan.disabled || !api.scanLegacy) return;
    const current = epoch;
    busy(true);
    try {
      const result = await (importing ? api.importLegacy(selected) : api.scanLegacy());
      if (epoch !== current) return;
      ({ pending, skipped } = result);
      open.hidden = !pending.length && !skipped;
      $('legacy-count').textContent = pending.length || '!';
      const message = pending.length ? label(pending.length + ' 条对话等待确认', pending.length + ' chats to review') :
        skipped ? label('部分记录未导入，原文件已保留', 'Some chats were skipped. Originals are intact.') :
          label('没有待导入的旧版对话', 'No previous chats to import');
      $('legacy-description').textContent = message;
      if (result.imported) showToast(label('已导入 ' + result.imported + ' 条旧版对话', 'Imported ' + result.imported + ' chats'));
      if (manual && !open.hidden) show();
      else if (importing) dialog.close();
      else if (manual && !result.imported) showToast(message);
      scan.dataset.ready = 'true';
    } catch (error) {
      if (epoch !== current) return;
      const message = errorMessage(error);
      $('legacy-description').textContent = message;
      if (dialog.open) {
        $('legacy-problems').hidden = false;
        $('legacy-problems').textContent = message;
      } else showToast(message);
    } finally {
      if (epoch === current) busy(false);
    }
  }

  dialog.oncancel = event => { if (scan.disabled) event.preventDefault(); };
  later.onclick = () => dialog.close();
  confirm.onclick = () => check({ importing: true });
  open.onclick = show;
  scan.onclick = () => check({ manual: true });
  return {
    reset() {
      epoch++;
      email = '';
      pending = selected = [];
      skipped = 0;
      dialog.close();
      groups.replaceChildren();
      open.hidden = true;
      $('legacy-email').textContent = $('legacy-count').textContent = $('legacy-problems').textContent = '';
      $('legacy-description').textContent = '检查本机 0.3.x 的历史对话';
      delete scan.dataset.ready;
      busy(false);
    },
    start(account) { email = account; return check(); }
  };
}
