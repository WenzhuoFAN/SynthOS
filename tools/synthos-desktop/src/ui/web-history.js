'use strict';

// A separate reader keeps web messages out of the local project/agent event pipeline.
function setupWebHistory({ api, openPage, showToast }) {
  const recent = $('web-recent'), list = $('web-list'), messages = $('web-messages');
  const scroller = $('library').querySelector('.library-scroll');
  const search = $('web-search');
  let poll, queued, expanded, loading, lastLoad = 0;
  let email, selected, archived, before, next, timer, retry, lastScroll;
  let epoch = 0, pageRequest = 0, sideRequest = 0;
  const label = (zh, en) => document.documentElement.lang === 'en' ? en : zh;
  const account = () => label('聊天记录', 'Chat history') + '  /  ' + email;

  function row(chat, compact) {
    const pick = button('', 'web-row', () => {
      if (compact) openPage(chat.id);
      else { lastScroll = scroller.scrollTop; void detail(chat.id); }
    });
    pick.title = chat.title;
    pick.dataset.id = chat.id;
    const time = new Date(chat.updatedAt).toLocaleDateString(document.documentElement.lang,
      compact ? { month: 'numeric', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' });
    if (chat.pinned || !compact) pick.append(icon(chat.pinned ? 'pin' : 'chat'));
    pick.append(element('span', 'thread-name', chat.title), element('time', '', time));
    return pick;
  }

  function highlight() {
    for (const item of recent.children) {
      if (item.dataset.id === selected) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
  }
  function preview(items) {
    recent.replaceChildren(...items.slice(0, 3).map(item => row(item, true)));
    $('web-side-status').textContent = items.length ? '' : label('暂无最近对话', 'No recent chats');
    $('web-side-status').title = '';
    highlight();
  }
  async function loadRecent() {
    if (!email) return;
    lastLoad = Date.now();
    const request = ++sideRequest;
    $('web-refresh').disabled = true;
    if (!recent.children.length) $('web-side-status').textContent = label('正在加载…', 'Loading…');
    try {
      const result = await api.getWebHistory();
      if (request !== sideRequest) return;
      preview(result.items);
      if (!$('web-page').hidden && !loading && !selected && !expanded && !archived && !search.value && !retry) {
        const top = scroller.scrollTop;
        list.replaceChildren(...result.items.map(item => row(item, false)));
        next = result.next;
        $('web-more').hidden = !next;
        status(list.children.length ? '' : label('暂无聊天记录', 'No chats yet'));
        scroller.scrollTop = top;
      }
    } catch (error) {
      if (request !== sideRequest) return;
      $('web-side-status').textContent = label('加载失败，请点击刷新', 'Could not load. Click refresh.');
      $('web-side-status').title = errorMessage(error);
    } finally {
      if (request === sideRequest) $('web-refresh').disabled = false;
    }
  }
  function refreshVisible() {
    if (!email || $('web-refresh').disabled) return;
    void loadRecent();
    if ($('web-page').hidden || retry || expanded || loading) return;
    if (!selected && !archived && !search.value) return;
    if (!selected) return void index();
    const request = pageRequest;
    void api.getWebHistory({ id: selected }).then(data => {
      if (request !== pageRequest || expanded || !$('web-title').textContent) return;
      const height = scroller.scrollTop;
      before = data.before;
      $('web-earlier').hidden = !before;
      $('web-title').textContent = data.title;
      messages.replaceChildren(...data.messages.map(messageRow));
      scroller.scrollTop = height;
    }).catch(error => {
      if (request !== pageRequest || error.code !== 'CHAT_NOT_FOUND') return;
      messages.replaceChildren();
      $('web-title').textContent = '';
      $('web-continue').hidden = $('web-earlier').hidden = true;
      status(errorMessage(error), () => index());
    });
  }
  function queueRefresh() {
    if (!email || queued) return;
    queued = setTimeout(() => {
      queued = null;
      refreshVisible();
    }, Math.max(120, lastLoad + 2500 - Date.now()));
  }
  window.addEventListener('focus', queueRefresh);
  window.addEventListener('online', queueRefresh);
  $('web-refresh').onclick = refreshVisible;
  $('web').onclick = () => openPage();

  function status(text, again) {
    loading = false;
    $('web-status').textContent = text;
    $('web-retry').hidden = !again;
    retry = again;
  }
  function begin(id) {
    clearTimeout(timer);
    selected = id;
    highlight();
    $('web-index').hidden = !!id;
    $('web-detail').hidden = !id;
    $('web-more').hidden = $('web-earlier').hidden = true;
    status(label('正在加载…', 'Loading…'));
    loading = true;
    return ++pageRequest;
  }
  function showFailure(error, again) {
    status(errorMessage(error), again);
  }
  async function index(append = false) {
    const request = begin(null);
    expanded = append;
    if (!append) {
      list.replaceChildren();
      scroller.scrollTop = 0;
    }
    messages.replaceChildren();
    $('web-title').textContent = '';
    const query = search.value.trim();
    try {
      const result = await api.getWebHistory({ archived, query, offset: append ? next : 0 });
      if (request !== pageRequest) return;
      if (!archived && !query && !append) preview(result.items);
      const seen = new Set([...list.children].map(item => item.dataset.id));
      for (const item of result.items) if (!seen.has(item.id)) list.append(row(item, false));
      next = result.next;
      $('web-more').hidden = !next;
      status(list.children.length ? '' : query ? label('没有匹配的对话', 'No matching chats') :
        archived ? label('暂无已归档的对话', 'No archived chats') : label('暂无聊天记录', 'No chats yet'));
    } catch (error) { if (request === pageRequest) showFailure(error, () => index(append)); }
  }
  function messageRow(item) {
    const user = item.role === 'user';
    const node = element('article', user ? 'user-row' : 'agent-row');
    if (!user) {
      const logo = element('img', 'agent-avatar');
      logo.src = 'logo.svg';
      logo.alt = 'SynthOS';
      node.append(logo);
    }
    const content = element('div', user ? 'user-bubble' : 'agent-text');
    if (user) content.textContent = item.text;
    else renderMarkdown(content, item.text);
    if (item.attachments || item.truncated || !item.text) {
      const hint = item.truncated ? label('消息较长，完整内容请在网页查看', 'Open the web chat to read the full message') :
        item.attachments ? label('附件请在网页查看', 'View attachments on the web') :
          label('请在网页查看此消息', 'View this message on the web');
      content.append(element('small', 'web-hint', hint));
    }
    node.append(content);
    return node;
  }
  async function detail(id, earlier = false) {
    const request = begin(id);
    expanded = earlier;
    if (!earlier) {
      $('web-title').textContent = '';
      $('web-continue').hidden = true;
      messages.replaceChildren();
      scroller.scrollTop = 0;
    }
    try {
      const data = await api.getWebHistory(earlier ? { id, before } : { id });
      if (request !== pageRequest) return;
      $('web-title').textContent = data.title;
      $('web-continue').hidden = false;
      before = data.before;
      $('web-earlier').hidden = !before;
      const height = scroller.scrollHeight;
      messages.prepend(...data.messages.map(messageRow));
      status(messages.children.length ? '' : label('这条对话暂无文字消息', 'No text messages in this chat'));
      if (earlier) scroller.scrollTop += scroller.scrollHeight - height;
    } catch (error) { if (request === pageRequest) showFailure(error, () => detail(id, earlier)); }
  }

  function close() {
    clearTimeout(timer);
    pageRequest++;
    selected = before = next = null;
    expanded = archived = false;
    lastScroll = 0;
    search.value = '';
    $('web-active').setAttribute('aria-pressed', 'true');
    $('web-archived').setAttribute('aria-pressed', 'false');
    $('web-title').textContent = '';
    $('web-continue').hidden = true;
    messages.replaceChildren();
    list.replaceChildren();
    status('');
    highlight();
  }
  $('web-continue').onclick = async () => {
    const current = epoch;
    $('web-continue').disabled = true;
    try { await api.openWebChat(selected); }
    catch (error) { if (epoch === current) showToast(errorMessage(error)); }
    finally { if (epoch === current) $('web-continue').disabled = false; }
  };
  $('web-back').onclick = () => {
    if (!list.children.length) return index();
    begin(null);
    messages.replaceChildren();
    $('web-title').textContent = '';
    $('web-more').hidden = !next;
    status('');
    scroller.scrollTop = lastScroll;
  };
  $('web-retry').onclick = () => retry?.();
  $('web-earlier').onclick = () => detail(selected, true);
  $('web-more').onclick = () => index(true);
  search.oninput = () => {
    clearTimeout(timer);
    pageRequest++;
    $('web-more').hidden = true;
    timer = setTimeout(() => void index(), 280);
  };
  for (const tab of ['active', 'archived']) {
    $('web-' + tab).onclick = () => {
      archived = tab === 'archived';
      $('web-active').setAttribute('aria-pressed', String(!archived));
      $('web-archived').setAttribute('aria-pressed', String(archived));
      void index();
    };
  }
  return {
    account, close,
    show(id) { close(); return id ? detail(id) : index(); },
    refresh: () => selected ? detail(selected) : index(),
    start(user) {
      if (!api.getWebHistory) return;
      email = user;
      $('web-section').hidden = false;
      clearInterval(poll);
      poll = setInterval(() => { if (!document.hidden) refreshVisible(); }, 30000);
      return loadRecent();
    },
    sync({ changed, failed }) {
      if (changed) queueRefresh();
      if (typeof failed === 'boolean') $('web-pending').textContent = failed ?
        label('部分记录尚未同步，将自动重试', 'Some chats are pending. Retrying automatically.') : '';
    },
    reset() {
      clearInterval(poll);
      clearTimeout(queued);
      queued = null;
      epoch++;
      sideRequest++;
      close();
      email = '';
      $('web-section').hidden = true;
      $('web-pending').textContent = '';
      $('web-refresh').disabled = $('web-continue').disabled = false;
      $('web-side-status').textContent = $('web-side-status').title = $('library-path').textContent = '';
      recent.replaceChildren();
    }
  };
}
