'use strict';

// Only slash commands navigate on send. Natural language and PDF attachments
// offer an optional shortcut, leaving the user's draft and ordinary chat intact.
function researchIntent(text, files = []) {
  const phrase = text.trim();
  if (phrase === '/papers') return { tab: 'local', command: true };
  const search = /^\/scholar(?:\s+(.{1,300}))?$/.exec(phrase);
  if (search) return { tab: 'online', command: true, query: search[1] || '' };
  if (phrase.startsWith('/')) return null;
  if (files.some(file => /\.pdf$/i.test(file))) return { tab: 'local' };
  if (phrase.length > 500 || !/(?:论文|文献|期刊|papers?\b|pdfs?\b|literature\b)/iu.test(phrase)) return null;
  const tabulate = /提取|整理|表格|汇总|批量|excel|extract|spreadsheet|tabulate/iu.test(phrase);
  if (tabulate && /本地|文件夹|目录|附件|\b(?:folder|directory|attached|local)\b/iu.test(phrase)) return { tab: 'local' };
  if (/查找|检索|搜(?:索|一下)?|帮我找|查[找看一下些]*文献|\b(?:find|search|look up)\b/iu.test(phrase)) return { tab: 'online' };
  if (tabulate) return { tab: 'local' };
  return null;
}

function setupResearch({ api, state, attachments, showToast }) {
  const list = $('research-list'), selected = new Set();
  const suggestions = ['question', 'method', 'data', 'findings', 'limitations'];
  const sources = { arxiv: 'arXiv', crossref: 'Crossref', openalex: 'OpenAlex' };
  const empty = () => ({ papers: [], hits: [], columns: [], failedSources: [] });
  let data = empty(), tab = 'local', epoch = 0, pending = false, progress = null, version = 0;
  let issuesOnly = false, previewSeq = 0;
  const problems = () => data.papers.filter(row => row.error || row.aiError || row.note || row.textWarning);
  const rows = () => tab === 'online' ? data.hits : issuesOnly ? problems() : data.papers;
  const ids = items => items.filter(item => selected.has(item.id)).map(item => item.id);
  const pdfFiles = () => attachments().filter(file => /\.pdf$/i.test(file));
  const pickedKeys = () => Array.from($('papers-fields').querySelectorAll(':checked'), input => input.value);
  const busy = () => pending || !!progress;

  function notice(text, error = false) {
    $('research-notice').textContent = text || '';
    $('research-notice').classList.toggle('failed', error);
  }
  function controls() {
    const locked = busy(), papers = ids(data.papers).length, hits = ids(data.hits).length;
    const count = ids(rows()).length;
    $('research-export').disabled = locked || !selected.size;
    $('research-export-count').textContent = selected.size ? ' (' + selected.size + ')' : '';
    $('research-selection').textContent = selected.size ? '已选本地 ' + papers + ' 篇 · 在线 ' + hits + ' 篇' : '';
    const usage = data.usage;
    $('research-usage').hidden = tab !== 'local' || !(usage?.input_tokens || usage?.output_tokens);
    $('research-usage').textContent = usage && (usage.input_tokens || usage.output_tokens)
      ? '本次登录文献提取用量 · 输入 ' + usage.input_tokens.toLocaleString() + ' / 输出 ' + usage.output_tokens.toLocaleString() + ' tokens' : '';
    $('research-select-all').checked = count > 0 && count === rows().length;
    $('research-select-all').indeterminate = count > 0 && count < rows().length;
    $('research-remove').hidden = tab !== 'local';
    $('research-remove').disabled = !count || locked;
    $('research-select-all').disabled = locked;
    $('papers-attachments').hidden = !pdfFiles().length;
    $('papers-workspace').title = state().workspaceLabel || '默认工作区';
    for (const el of $('research-page').querySelectorAll('#papers-local button, #papers-online button, input:not(#research-select-all), select, .paper-action')) {
      el.disabled = locked;
    }
    $('papers-workspace').disabled = locked || !state().localId || state().readOnly || state().cleaned;
    const ready = data.papers.filter(row => selected.has(row.id) && !row.error);
    const chars = ready.reduce((sum, row) => sum + row.chars, 0);
    const fields = pickedKeys().length + $('papers-custom').value.split(/[,，、]/u).filter(s => s.trim()).length;
    $('papers-extract').disabled = locked || !ready.length || !fields || !$('papers-model').value;
    $('papers-field-summary').textContent = fields + ' 个字段';
    $('papers-estimate').textContent = '可处理 ' + ready.length + ' 篇，约 ' + chars.toLocaleString() +
      ' 个字符。使用当前账号计费，相同模型和字段已完成的论文会跳过。';
  }
  function sync(value) {
    progress = value;
    $('research-running').hidden = $('research-progress').hidden = !value;
    if (value) {
      const action = { read: '本地读取', extract: 'AI 提取', search: '检索中' }[value.kind];
      $('research-step').textContent = [action, value.total && (value.done + ' / ' + value.total), value.item,
        value.waitingMs && '限流等待约 ' + Math.ceil(value.waitingMs / 1000) + ' 秒'].filter(Boolean).join(' · ');
    }
    controls();
  }
  function modelOptions() {
    const model = $('papers-model');
    const previous = model.value || state().model;
    model.replaceChildren(...(state().models || []).map(name => new Option(name, name)));
    model.value = previous || '';
    if (!model.value) model.prepend(new Option('请选择可用模型', '', true, true));
  }
  function prepareFields() {
    if ($('papers-fields').children.length) return;
    for (const column of data.columns) {
      const label = element('label'), checkbox = element('input');
      checkbox.type = 'checkbox';
      checkbox.value = column.key;
      checkbox.checked = suggestions.includes(column.key);
      label.title = column.description;
      label.append(checkbox, document.createTextNode(column.label));
      $('papers-fields').append(label);
    }
  }

  const preview = $('paper-preview');
  async function showPage(id, number) {
    const seq = ++previewSeq;
    try {
      const page = await api.getPaperPage(id, number);
      if (seq !== previewSeq) return;
      $('paper-preview-title').textContent = page.name;
      $('paper-preview-text').textContent = page.text;
      $('paper-preview-meta').textContent = '第 ' + number + ' / ' + page.pageCount + ' 页 · ' +
        (page.truncated ? '仅显示截取的文字，完整内容请查看原文件' : '本地提取的文字，排版以原文件为准');
      for (const [side, target] of [['prev', page.previous], ['next', page.next]]) {
        const btn = $('paper-preview-' + side);
        btn.disabled = !target;
        btn.onclick = () => showPage(id, target);
      }
      $('paper-preview-reveal').onclick = () => api.revealPaper(id).catch(err => {
        $('paper-preview-meta').textContent = errorMessage(err);
      });
      if (!preview.open) preview.showModal();
      $('paper-preview-text').scrollTop = 0;
    } catch (err) { if (seq === previewSeq) notice(errorMessage(err), true); }
  }
  $('paper-preview-close').onclick = () => preview.close();
  preview.onclose = () => {
    previewSeq++;
    for (const part of ['title', 'meta', 'text']) $('paper-preview-' + part).textContent = '';
  };

  function field(details, name, text, source, view, custom = false) {
    if (!text) return;
    const row = element('div', 'paper-field');
    row.append(element('strong', custom ? 'research-data' : '', name), element('span', 'research-data', text));
    if (view) row.append(button(source, 'paper-citation', view));
    else if (source) row.append(element('small', '', source));
    details.append(row);
  }
  function detailFor(row, local) {
    const details = element('div', 'paper-details');
    const actions = element('div', 'research-actions');
    if (local) {
      field(details, '文件名', row.name, row.pageCount ? row.pageCount + ' 页' : '');
      for (const col of [...data.columns, ...(row.customFields || [])]) {
        const info = col.key ? row.fields[col.key] : col.info;
        if (info) field(details, col.label, info.value, [info.model,
          info.page ? '第 ' + info.page + ' 页' : 'PDF 属性', info.tentative && '待核对'].filter(Boolean).join(' · '),
        info.page && (() => showPage(row.id, info.page)), !col.key);
      }
      for (const note of [row.error, row.aiError, row.note, row.textWarning, row.truncated && '长文已截取，请核对原文。']) {
        if (note) details.append(element('p', 'paper-warning', note));
      }
      if (row.fields.title) actions.append(button('用标题检索', 'secondary small paper-action', () => switchTab('online', row.fields.title.value)));
      actions.append(button('显示原文件', 'secondary small paper-action', () => api.revealPaper(row.id).catch(err => notice(errorMessage(err), true))));
    } else {
      field(details, '作者', row.authors.join(', '));
      field(details, '期刊/会议', row.venue, row.year);
      field(details, 'DOI', row.doi);
      field(details, '摘要', row.abstract);
      for (const [kind, label] of [['url', '查看原文'], ['pdfUrl', '查看 PDF']]) {
        if (!row[kind]) continue;
        const visit = button('', 'secondary small paper-action', () => openLink({ kind, id: row.id }));
        visit.title = row[kind];
        visit.append(document.createTextNode(label + ' · ' + new URL(row[kind]).hostname), icon('open'));
        actions.append(visit);
      }
      if (!actions.children.length) actions.append(button('在浏览器中查找', 'secondary small paper-action',
        () => openLink({ kind: 'scholar', query: row.title.slice(0, 300) })));
    }
    if (actions.children.length) details.append(actions);
    return details;
  }

  function makeRow(row, local, expanded) {
    const item = element('article', 'paper-row');
    const check = element('input'), detail = element('details'), summary = element('summary');
    check.type = 'checkbox';
    check.checked = selected.has(row.id);
    const name = local ? row.fields.title?.value || row.name : row.title;
    check.setAttribute('aria-label', '选择 ' + name);
    check.onchange = () => { if (check.checked) selected.add(row.id); else selected.delete(row.id); controls(); };
    const title = element('div', 'paper-title research-data');
    const error = local && (row.error || row.aiError || row.note || row.textWarning);
    const byline = local ? [row.fields.authors?.value, row.fields.year?.value, row.name !== name && row.name]
      : [row.authors.slice(0, 3).join(', '), row.year, row.venue, sources[row.source]];
    title.append(element('strong', '', name), element('span', error ? 'paper-warning' : '', error || byline.filter(Boolean).join(' · ')));
    const status = local ? (error ? '需处理' : row.model ? '已提取' : '本地读取') : '被引 ' + row.citedBy;
    const badge = element('small', 'paper-badge' + (error ? ' warning' : local && row.model ? ' ready' : ''), status);
    summary.append(title, badge, icon('down'));
    detail.append(summary);
    detail.ontoggle = () => {
      if (!detail.open || detail.children.length > 1) return;
      detail.append(detailFor(row, local));
      controls();
    };
    detail.dataset.id = row.id;
    detail.open = expanded.has(row.id);
    item.append(check, detail);
    return item;
  }
  function renderList() {
    if (!problems().length) issuesOnly = false;
    const local = tab === 'local', items = rows();
    const expanded = new Set(Array.from(list.querySelectorAll('details[open]'), el => el.dataset.id));
    $('research-selection-tools').hidden = !items.length;
    $('papers-options').hidden = !data.papers.length;
    $('scholar-sources').hidden = !data.failedSources.length;
    $('scholar-sources').textContent = '暂时不可用的来源有 ' + data.failedSources.map(s => sources[s]).join('、');
    const errors = local && problems().length;
    $('research-issues').hidden = !errors;
    $('research-issues').setAttribute('aria-pressed', String(issuesOnly));
    $('research-issues').textContent = issuesOnly ? '查看全部' : '只看需处理';
    $('research-count').textContent = [!local && data.query, (local ? data.papers.length : items.length) + ' 篇',
      errors && errors + ' 篇需处理'].filter(Boolean).join(' · ');
    if (items.length) list.replaceChildren(...items.map(row => makeRow(row, local, expanded)));
    else {
      const empty = element('div', 'library-empty');
      empty.append(icon(local ? 'folder' : 'book'), element('strong', '', local ? '选择一批论文，生成可核对的表格' :
        data.query ? '没有匹配的文献' : '检索公开文献'));
      empty.append(element('span', '', local ? '每篇 PDF 一行，保留原文件名、页码依据和失败原因。' :
        '按 DOI 和标题合并重复结果，按被引次数排序。'));
      list.replaceChildren(empty);
    }
    $('research-reveal').hidden = !data.exportName;
    $('research-reveal').textContent = data.exportName ? '显示 ' + data.exportName + ' ↗' : '';
    controls();
  }

  function display(next) {
    const previous = new Set([...data.papers, ...data.hits].map(r => r.id));
    data = next;
    const available = new Set([...data.papers, ...data.hits].map(r => r.id));
    for (const id of selected) if (!available.has(id)) selected.delete(id);
    for (const id of available) if (!previous.has(id)) selected.add(id);
    prepareFields();
    modelOptions();
    renderList();
    notice(data.notice);
    sync(data.progress);
  }
  async function refresh() {
    const seq = ++version;
    if (!api.getResearch) return notice('请在桌面应用中使用文献助手', true);
    try {
      const next = await api.getResearch();
      if (seq === version) display(next);
    } catch (err) { if (seq === version) notice(errorMessage(err), true); }
  }
  function switchTab(next, query) {
    tab = next;
    issuesOnly = false;
    const local = next === 'local';
    $('papers-tab').setAttribute('aria-pressed', String(local));
    $('scholar-tab').setAttribute('aria-pressed', String(!local));
    $('papers-local').hidden = !local;
    $('papers-online').hidden = local;
    if (typeof query === 'string') $('scholar-query').value = query.slice(0, 300);
    $('research-page').parentElement.scrollTop = 0;
    notice('');
    renderList();
    if (!local) $('scholar-query').focus();
  }
  async function execute(fn, target) {
    if (busy()) return;
    const token = epoch;
    pending = true;
    version++;
    controls();
    notice('');
    try {
      const next = await fn();
      if (epoch !== token) return;
      version++;
      if (target && (next.papers.length > data.papers.length || next.papers.some((row, i) => !row.error && data.papers[i]?.error))) switchTab(target);
      display(next);
    } catch (error) {
      if (epoch !== token) return;
      await refresh();
      if (epoch === token) notice(errorMessage(error), true);
    } finally {
      if (epoch === token) { pending = false; controls(); }
    }
  }
  async function openLink(options) {
    const token = epoch;
    try {
      if (await api.openLiterature(options) && token === epoch) {
        showToast('已交给系统默认浏览器打开');
        return true;
      }
    } catch (error) { if (token === epoch) notice(errorMessage(error), true); }
    return false;
  }
  for (const source of ['folder', 'files', 'workspace', 'attachments']) {
    $('papers-' + source).onclick = () => execute(() => api.addPapers({ source, localId: state().localId,
      files: source === 'attachments' ? pdfFiles() : undefined }));
  }
  $('scholar-import').onclick = () => execute(() => api.addPapers({ source: 'files' }), 'local');
  const surface = $('research-page').parentElement;
  surface.ondragover = event => {
    if ($('research-page').hidden || !event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = busy() ? 'none' : 'copy';
    surface.classList.toggle('receiving-papers', !busy());
  };
  surface.ondragleave = event => {
    if (!surface.contains(event.relatedTarget)) surface.classList.remove('receiving-papers');
  };
  surface.ondrop = event => {
    surface.classList.remove('receiving-papers');
    if ($('research-page').hidden || !event.dataTransfer?.files.length) return;
    event.preventDefault();
    const files = Array.from(event.dataTransfer.files);
    void execute(() => api.dropPapers(files), 'local');
  };
  $('papers-tab').onclick = () => switchTab('local');
  $('scholar-tab').onclick = () => switchTab('online');
  $('research-issues').onclick = () => { issuesOnly = !issuesOnly; renderList(); };
  $('research-select-all').onchange = event => {
    for (const row of rows()) {
      if (event.target.checked) selected.add(row.id);
      else selected.delete(row.id);
    }
    renderList();
  };
  $('research-remove').onclick = async () => {
    const papers = ids(rows());
    if (await askUser('移出 ' + papers.length + ' 篇论文？', { detail: '将清除所选论文的本次提取结果。原文件和已导出的表格会保留。', action: '移出列表' })) {
      await execute(() => api.clearPapers(papers));
    }
  };
  $('papers-fields').onchange = $('papers-model').onchange = $('papers-custom').oninput = controls;
  $('papers-extract').onclick = () => execute(() => api.extractPapers({ model: $('papers-model').value,
    ids: ids(data.papers), keys: pickedKeys(), custom: $('papers-custom').value.trim() }));
  $('scholar-form').onsubmit = event => {
    event.preventDefault();
    const number = id => $(id).value ? Number($(id).value) : null;
    const sources = Array.from($('scholar-form').querySelectorAll('input:checked'), box => box.value);
    void execute(() => api.searchLiterature({ query: $('scholar-query').value, sources, yearFrom: number('scholar-from'),
      yearTo: number('scholar-to'), limit: number('scholar-limit') }));
  };
  $('scholar-browser').onclick = () => openLink({ kind: 'scholar', query: $('scholar-query').value });
  $('scholar-portal-form').onsubmit = async event => {
    event.preventDefault();
    if (busy() || $('scholar-visit').disabled) return;
    $('scholar-visit').disabled = true;
    notice('');
    if (await openLink({ kind: 'portal', address: $('scholar-address').value })) {
      $('scholar-portal-form').reset();
      $('scholar-portal').open = false;
    }
    controls();
  };
  $('research-export').onclick = () => execute(() => api.exportResearch({ papers: ids(data.papers), hits: ids(data.hits) }));
  $('research-reveal').onclick = () => api.revealResearch().catch(err => notice(errorMessage(err), true));
  $('research-stop').onclick = () => api.cancelResearch().catch(err => notice(errorMessage(err), true));

  return { refresh, sync, switchTab, reset() {
    version++; epoch++; previewSeq++;
    if (preview.open) preview.close();
    pending = false;
    data = empty();
    tab = 'local';
    selected.clear();
    $('papers-fields').replaceChildren();
    $('papers-model').replaceChildren();
    $('papers-custom').value = '';
    $('papers-options').open = false;
    $('scholar-form').reset();
    $('scholar-portal-form').reset();
    $('scholar-portal').open = false;
    $('research-step').textContent = '';
    switchTab('local');
    sync(null);
  } };
}

if (typeof module !== 'undefined') module.exports = { researchIntent };
