'use strict';

function setupReview({ api, state, showToast, sendComment, restored, branchChanged }) {
  const panel = $('review-panel'), body = $('review-body'), scope = $('scope');
  let generation = 0, selected, data, busy = false;
  const open = () => !panel.hidden;
  function toggle(next = !open()) {
    panel.hidden = !next;
    $('review-toggle').setAttribute('aria-expanded', String(next));
    $('workbench').classList.toggle('reviewing', next);
    if (next) void refresh();
    else generation++;
  }
  function totals(added, removed) {
    return [element('span', 'plus', '+' + added), element('span', 'minus', '−' + removed)];
  }
  function empty(message, symbol = 'check') {
    const node = element('div', 'panel-empty');
    node.append(icon(symbol), element('p', '', message));
    body.replaceChildren(node);
  }
  async function refresh(reset = false) {
    const seq = ++generation;
    if (reset) {
      data = null;
      selected = null;
      $('commit-message').value = '';
      $('commit-form').hidden = true;
      $('review-scope').hidden = true;
      body.replaceChildren();
    }
    if (!open() || !state().localId) return;
    const localId = state().localId;
    body.setAttribute('aria-busy', 'true');
    body.inert = $('commit-form').inert = true;
    try {
      const next = await api.review({ scope: scope.value, file: selected, localId });
      if (seq !== generation || localId !== state().localId) return;
      data = next;
      selected = data.file;
      branchChanged(data);
      $('review-title').textContent = data.git ? '审查' : '任务快照';
      $('review-scope').hidden = $('commit-form').hidden = !data.git;
      body.replaceChildren();
      if (data.git) renderGit();
      else renderTimeline();
    } catch (error) {
      if (seq !== generation) return;
      $('commit-form').hidden = true;
      empty(errorMessage(error), 'refresh');
    } finally {
      if (seq === generation) {
        body.setAttribute('aria-busy', 'false');
        body.inert = $('commit-form').inert = false;
      }
    }
  }
  async function action(name, hunk) {
    if (busy || !data || body.inert) return;
    const input = { action: name, scope: scope.value, revision: data.revision, file: selected, hunk,
      localId: state().localId, message: $('commit-message').value };
    if (name === 'revert' && !await askUser(hunk == null ? '还原这个文件？' : '撤销这个变更块？',
      { detail: selected + (scope.value === 'last' ? ' 将撤销上一轮的相应修改。' : ' 将丢弃选中范围内的本地更改。'),
        action: '还原', danger: true })) return;
    if (name === 'commit' && !await askUser('提交已暂存的更改？',
      { detail: data.staged.join('\n'), action: '提交 ' + data.staged.length + ' 个文件' })) return;
    busy = true;
    try {
      await api.gitChange(input);
      if (input.localId !== state().localId) return;
      if (name === 'commit') { $('commit-message').value = ''; showToast('提交成功'); }
    } catch (error) { showToast(errorMessage(error), 5000); }
    finally { busy = false; void refresh(); }
  }
  function renderGit() {
    const files = data.files;
    $('totals').replaceChildren(...totals(files.reduce((n, f) => n + f.added, 0), files.reduce((n, f) => n + f.removed, 0)));
    const count = data.staged.length;
    $('commit').textContent = '提交' + (count ? ' (' + count + ')' : '');
    $('commit').disabled = !count || state().running;
    $('generate-message').disabled = !count;
    $('commit-message').placeholder = count ? '输入提交说明' : '请先暂存文件';
    if (!files.length) return empty({ all: '没有未提交的更改', last: '上一轮没有文件变更', staged: '暂存区为空' }[scope.value]);
    const list = element('div', 'change-list');
    for (const item of files) {
      const btn = button('', 'review-file', () => { selected = item.path; void refresh(); });
      btn.setAttribute('aria-pressed', String(selected === item.path));
      btn.title = item.path;
      btn.append(icon(item.staged ? 'check' : 'file'), element('span', 'file-name', item.path));
      if (item.staged) btn.append(element('small', '', '已暂存'));
      if (item.binary) btn.append(element('small', '', '二进制'));
      else btn.append(...totals(item.added, item.removed));
      list.append(btn);
    }
    body.append(list);
    list.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
    const file = files.find(item => item.path === selected);
    const tools = element('div', 'file-tools');
    const label = element('span', 'file-name', basename(selected));
    label.title = selected;
    const stage = button(file.staged ? '取消暂存' : '暂存', 'secondary small', () => action(file.staged ? 'unstage' : 'stage'));
    stage.id = 'stage-file';
    const undo = button('还原', 'subtle small', () => action('revert'));
    undo.id = 'revert-file';
    const protectedIndex = scope.value !== 'last' && file.staged;
    undo.disabled = state().running || protectedIndex || data.tooLarge;
    if (protectedIndex) undo.title = '先取消暂存，以免覆盖已有的暂存内容';
    stage.disabled = state().running;
    tools.append(label, stage, undo);
    body.append(tools);
    const code = element('div', 'diff-view');
    if (file.indexOnly) code.append(element('p', 'diff-note', '工作区与 HEAD 一致，以下是已暂存的内容。'));
    if (!data.hunks.length) code.append(element('p', 'diff-note', data.note || '仅文件属性发生变化'));
    data.hunks.forEach((hunk, index) => {
      const header = element('div', 'hunk-head');
      const revert = button('撤销此块', 'subtle small', () => action('revert', index));
      revert.disabled = undo.disabled;
      header.append(element('code', '', hunk.header), revert);
      code.append(header);
      for (const line of hunk.lines) {
        const item = element('button', 'diff-line ' + line.kind);
        item.type = 'button';
        item.title = '点击添加行批注';
        const sign = { add: '+', remove: '−' }[line.kind] || ' ';
        item.append(element('span', 'number', line.old), element('span', 'number', line.new),
          element('span', 'sign', sign), element('code', '', line.text));
        item.addEventListener('click', async () => {
          const reference = file.path + ':' + (line.new ?? line.old) + (line.kind === 'remove' ? '（原文件）' : '');
          const comment = await askUser('添加行批注', { detail: reference + '\n' + line.text.slice(0, 240),
            value: '', action: '发送给 AI 修改' });
          if (comment) await sendComment('请根据审查批注修改 ' + reference + '\n代码：' + line.text + '\n批注：' + comment);
        });
        item.disabled = line.kind === 'note';
        code.append(item);
      }
    });
    body.append(code);
  }
  function renderTimeline() {
    if (!data.timeline.length) return empty(data.reason || '任务结束后，可在这里查看并撤销文件修改', 'clock');
    const list = element('div', 'snapshots');
    for (const item of data.timeline) {
      const card = element('section', 'snapshot');
      const date = new Date(item.time).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      card.append(element('small', '', date + ' · ' + (STATUS_TEXT[item.status] || '已结束')), element('strong', '', item.text));
      for (const [kind, sign] of [['added', '+'], ['modified', '~'], ['deleted', '−']]) {
        for (const path of item.changed?.[kind] || []) card.append(element('div', 'snap-path ' + kind, sign + '  ' + path));
      }
      const undo = button(item.undone ? '已撤销' : item.expired ? '快照已过期' : item.undoable ? '撤销本次修改' : '无可撤销的更改', 'secondary small snapshot-undo', async () => {
        const id = state().localId;
        undo.disabled = true;
        try {
          const result = await api.undo(item.turnId, id);
          if (id !== state().localId) return;
          if (result.restored) { restored(item.turnId); showToast('快照已恢复'); await refresh(); }
          else showToast('以下文件已更改，未撤销：' + result.conflicts.join('、'), 5000);
        } catch (error) { showToast(errorMessage(error)); }
        finally { undo.disabled = false; }
      });
      undo.disabled = !item.undoable || state().running;
      card.append(undo);
      list.append(card);
    }
    body.append(list);
  }
  $('review-toggle').onclick = () => toggle();
  $('review-close').onclick = () => toggle(false);
  $('review-refresh').onclick = () => refresh();
  scope.onchange = () => { void refresh(); };
  $('generate-message').onclick = () => { $('commit-message').value = data.suggestion; };
  $('commit-form').onsubmit = event => { event.preventDefault(); void action('commit'); };
  return { refresh, toggle, open };
}
