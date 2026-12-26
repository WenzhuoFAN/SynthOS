'use strict';

const { randomUUID } = require('node:crypto');
const { isIP } = require('node:net');
const { commandPolicy } = require('./policy');

// Only a whole, user-authored navigation request can reach the system browser.
// Never resolve arbitrary words through a search engine or interpret a shell command.
const sites = new Map([
  ['github', 'github.com'], ['谷歌', 'www.google.com'], ['google', 'www.google.com'],
  ['youtube', 'www.youtube.com'], ['百度', 'www.baidu.com'], ['synthos', 'synthos.example.invalid'],
  ['谷歌学术', 'scholar.google.com'], ['google scholar', 'scholar.google.com'],
  ['知网', 'www.cnki.net'], ['中国知网', 'www.cnki.net'], ['arxiv', 'arxiv.org'],
  ['pubmed', 'pubmed.ncbi.nlm.nih.gov'], ['维基百科', 'zh.wikipedia.org'], ['wikipedia', 'www.wikipedia.org'],
  ['日亚', 'www.amazon.co.jp'], ['美亚', 'www.amazon.com']
]);

function webAddress(dest) {
  const invalid = () => new Error('请提供完整的 HTTP 或 HTTPS 网址，不要包含凭据或命令。');
  if (typeof dest !== 'string' || dest.length > 2048) throw invalid();
  const prefix = /^https?:\/\//i;
  const authority = dest.replace(prefix, '').split(/[/?#]/, 1)[0];
  if (!authority || /[@%]/.test(authority) ||
      /[\s\p{Cc}\p{Cf}<>"'\\|;\x60]|\$\(|%(?:00|0a|0d)/iu.test(dest)) throw invalid();
  let url;
  try { url = new URL(dest); } catch { throw invalid(); }
  const sensitive = /^(?:(?:access|refresh|id)[_-]?)?token$|^(?:password|passwd|api[_-]?key|secret|session[_-]?id|authorization|client[_-]?secret)$/i;
  const fragment = new URLSearchParams(url.hash.slice(1).split('?').at(-1));
  if ([...url.searchParams.keys(), ...fragment.keys()].some(key => sensitive.test(key))) throw invalid();
  const ipv6 = url.hostname.startsWith('[') && isIP(url.hostname.slice(1, -1)) === 6;
  if (!prefix.test(dest) || url.username || url.password || url.href.length > 2048 ||
      (!ipv6 && !url.hostname.split('.').every(label => /^(?!-)[a-z0-9-]{1,63}(?<!-)$/i.test(label)))) throw invalid();
  return url;
}

function needsConfirmation(url) {
  return url.protocol !== 'https:' || !!url.port || !!isIP(url.hostname) || url.hostname.startsWith('[') ||
    !url.hostname.includes('.') || /\.(?:local|localhost|internal|lan|home|localdomain)$/i.test(url.hostname) ||
    url.hostname.split('.').some(part => part.startsWith('xn--'));
}

// Verify the entire target in the saved message, not a shorter path, an
// unrelated host prefix, or a URL nested inside another link's query string.
function hasReplyLink(text, href) {
  if (typeof text !== 'string' || typeof href !== 'string' || !href.startsWith('https://')) return false;
  for (const match of text.matchAll(/\]\((https:\/\/[^\s<>"'()\x60]+)\)|https:\/\/[^\s<>"'\x60，。；、（）]+/gu)) {
    if ((match[1] || match[0].replace(/[.,!?:;)\]}]+$/, '')) === href) return true;
  }
  return false;
}

function browserTarget(text, timeZone) {
  if (typeof text !== 'string' || /[\r\n\u2028\u2029]/.test(text)) return null;
  const request = text.trim().replace(/^(?:请你?|麻烦你?)?(?:帮我)?/u, '').trimStart();
  if (request.length > 4096) {
    if (/^(?:打开|访问|(?:用|在).*?浏览器.{0,5}(?:打开|访问)|open |visit )\s*https?:\/\//iu.test(request)) {
      throw new Error('网址过长，请使用不超过 2048 个字符的完整网址');
    }
    return null;
  }
  // A personal sign-in is a browser handoff only. Do not strip further tasks
  // or change a path that happens to end with words about signing in.
  const instruction = request
    .replace(/[，,。]\s*(?:让)?我(?:自己|来|自己来)?登录[。！!]?$/u, '')
    .replace(/让我(?:自己)?登录[。！!]?$/u, suffix => /[/?#]/.test(request) ? suffix : '')
    .replace(/\s+so I can (?:sign|log) in[.!]?$/i, '');
  const explicit = /^(?:用|使用|通过|在)\s*(?:系统)?(?:默认)?浏览器(?:中|里)?\s*(?:帮我)?(?:打开|访问|进入)\s*(.+)$/u.exec(instruction) ||
    /^打开(?:系统)?(?:默认)?浏览器\s*[,，]?\s*(?:进入|访问|前往|打开)\s*(.+)$/u.exec(instruction);
  const zh = explicit || /^(?:打开|访问)\s*(.+)$/u.exec(instruction);
  const en = !zh && /^(?:please\s+)?(?:open|visit)\s+(?:the\s+website\s+)?(.+?)(\s+in\s+(?:(?:my|the|a)\s+)?(?:default\s+)?browser)?[.]?$/i.exec(instruction);
  if (!zh && !en) return null;
  const browser = explicit || en?.[2] || request !== instruction || instruction.startsWith('访问') || /^visit /i.test(instruction);
  const dest = (zh || en)[1].trim().replace(/^(?:网址|链接)[：:]?\s*/u, '')
    .replace(/^本地\s*(?=localhost:)/i, '').replace(/[。！!]$/u, '');
  const name = dest.toLowerCase().replace(/(?:的?官网|首页|网站)$/u, '');
  let host = sites.get(name);
  if (/^(?:亚马逊|amazon)$/.test(name)) {
    const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    host = zone === 'Asia/Tokyo' ? 'www.amazon.co.jp' : 'www.amazon.com';
  } else if (/^(?:日本亚马逊|亚马逊日本站?|amazon (?:jp|japan))$/.test(name)) {
    host = 'www.amazon.co.jp';
  } else if (/^(?:美国亚马逊|亚马逊美国站?|amazon (?:us|usa))$/.test(name)) {
    host = 'www.amazon.com';
  }
  if (host) return new URL('https://' + host);
  // Avoid treating file names like README.md or a multi-step coding task as a URL.
  if (/[\s，。；、]|(?:然后|并且|接着|顺便|帮我)|[并再后](?:帮|登录|搜索|下载|查看|截图|打开|告诉|整理|提取)/u.test(dest) ||
      /^(?:[a-z]:[\\/]|[.~@]|\/(?!\/))/i.test(dest)) return null;
  if (/^https?:\/\//i.test(dest)) return webAddress(dest);
  const hostPort = /^(?:localhost|[\w.-]+\.[\w-]+|\[[a-f0-9:]+\]):\d+(?:[/?#]|$)/i.test(dest);
  if (!hostPort && /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(dest)) return webAddress(dest);
  if (/\.(?:html?|md|txt|pdf|csv|xlsx?|docx?|pptx?|tsx?|jsx?|json|css|py|go|sh|zip|png|jpe?g|svg)$/i.test(dest) &&
      !dest.includes('/')) return null;
  if (!hostPort && !/^www\./i.test(dest) && !/^[\w.-]+\.(?:com|org|net|edu|gov|io|cn|jp|uk|ai|dev|invalid)(?:[/?#]|$)/i.test(dest) &&
      !(browser && /^[^/?#]+\./.test(dest))) {
    if ((browser || /(?:官网|网站|首页)$/u.test(dest)) && /^[\p{L}\p{N}-]{1,50}$/u.test(dest) &&
        !/(?:文件|代码|项目|目录|工作区|附件|脚本|本地|并|之后)/u.test(dest)) {
      throw new Error('无法确定这个网站的完整网址。请用「打开 https://…」指定地址，登录时请在浏览器中操作。');
    }
    return null;
  }
  return webAddress((/^localhost:/i.test(dest) ? 'http://' : 'https://') + dest);
}

// These local turns keep their own request IDs and never start or interrupt Codex.
function createBrowserTurns(emit, getPreferences) {
  let current;
  function finish(turn, status) {
    if (turn !== current) return;
    current = null;
    clearTimeout(turn.timer);
    if (turn.pending) emit('approval-resolved', { requestId: turn.requestId });
    const fields = { turnId: turn.id, localAction: 'browser' };
    if (status === 'completed') {
      emit('agent-message', { ...fields, itemId: turn.id, text: '已将 ' + turn.url.host + ' 交给系统默认浏览器打开。' });
    } else if (status === 'failed') {
      emit('error', { ...fields, code: 'BROWSER_OPEN_FAILED', retrying: false, url: turn.url.href,
        message: '无法确认系统默认浏览器已打开 ' + turn.url.hostname + '。请检查默认浏览器设置后再试。' });
    }
    emit('turn-completed', { ...fields, status, undoable: false });
  }

  async function launch(turn) {
    turn.timer = setTimeout(() => finish(turn, 'failed'), 10000);
    try { await turn.open(turn.url.href); }
    catch { finish(turn, 'failed'); return; }
    finish(turn, 'completed');
  }

  function start(text, url, open, mode) {
    const prefs = getPreferences();
    const danger = needsConfirmation(url) || commandPolicy('open ' + url.href, prefs).danger || commandPolicy(text, prefs).danger;
    const turn = { id: randomUUID(), url, open, pending: mode === 'ask' || danger };
    current = turn;
    emit('turn-started', { turnId: turn.id, localAction: 'browser', text, attachments: [] });
    if (turn.pending) {
      turn.requestId = randomUUID();
      emit('approval', { turnId: turn.id, requestId: turn.requestId, kind: 'browser', url: url.href, danger });
    } else {
      void launch(turn);
    }
    return { turnId: turn.id };
  }

  function approve(requestId, decision) {
    const turn = current;
    if (!turn?.pending || turn.requestId !== requestId) throw new Error('该审批已结束');
    turn.pending = false;
    emit('approval-resolved', { requestId });
    if (decision === 'accept') void launch(turn);
    else finish(turn, 'interrupted');
    return true;
  }

  return { start, approve, running: () => !!current, interrupt: () => { if (current) finish(current, 'interrupted'); } };
}

module.exports = { browserTarget, createBrowserTurns, webAddress, needsConfirmation, hasReplyLink };
