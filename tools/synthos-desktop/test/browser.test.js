'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { browserTarget, hasReplyLink } = require('../src/main/browser');

test('authorization for an assistant link matches the entire URL, including its path and query', () => {
  const raw = 'https://papers.example.invalid/articles/1?lang=zh';
  const text = '见 [原文](' + raw + ')，以及 https://library.example.invalid/book。';
  assert.equal(hasReplyLink(text, raw), true);
  assert.equal(hasReplyLink(text, 'https://library.example.invalid/book'), true);
  assert.equal(hasReplyLink(text, raw.split('?')[0]), false);
  assert.equal(hasReplyLink(text, 'https://papers.example.invalid'), false);
  assert.equal(hasReplyLink('https://example.invalid/redirect?target=' + raw, raw), false);
  assert.equal(hasReplyLink('https://example.invalid/file.pdf.', 'https://example.invalid/file.pdf'), true);
});

test('one explicit navigation request resolves locally, with region-specific and explicit destinations', () => {
  // URL construction only. This suite must never start a browser or contact the sites.
  const tokyo = 'Asia/Tokyo';
  assert.equal(browserTarget('用浏览器打开亚马逊', tokyo).href, 'https://www.amazon.co.jp/');
  assert.equal(browserTarget('请帮我用默认浏览器打开亚马逊。', tokyo).href, 'https://www.amazon.co.jp/');
  assert.equal(browserTarget('打开亚马逊美国站', tokyo).href, 'https://www.amazon.com/');
  assert.equal(browserTarget('打开日本亚马逊', 'America/New_York').href, 'https://www.amazon.co.jp/');
  assert.equal(browserTarget('Open Amazon in my browser', 'America/New_York').href, 'https://www.amazon.com/');
  assert.equal(browserTarget('在浏览器中打开 GitHub').href, 'https://github.com/');
  assert.equal(browserTarget('打开 https://EXAMPLE.invalid/a?x=1&y=2#part').href, 'https://example.invalid/a?x=1&y=2#part');
  assert.equal(browserTarget('请在系统默认浏览器里打开 docs.example.invalid/guide').href, 'https://docs.example.invalid/guide');
  assert.equal(browserTarget('Open https://example.invalid/docs in the default browser.').href, 'https://example.invalid/docs');
  assert.equal(browserTarget('打开 www.example.invalid').href, 'https://www.example.invalid/');
  assert.equal(browserTarget('用浏览器打开 example.invalid:8080/path').href, 'https://example.invalid:8080/path');
  assert.equal(browserTarget('用浏览器打开 localhost:3000').href, 'http://localhost:3000/');
  assert.equal(browserTarget('用浏览器打开 https://[::1]/').href, 'https://[::1]/');
  assert.equal(browserTarget('请打开浏览器访问 https://catalogue.example.invalid/search?q=book').href, 'https://catalogue.example.invalid/search?q=book');
  assert.equal(browserTarget('帮我打开网址：library.example.edu/resources').href, 'https://library.example.edu/resources');
  assert.equal(browserTarget('通过浏览器打开 学校.中国/图书馆').hostname, new URL('https://学校.中国').hostname);
  assert.equal(browserTarget('打开浏览器，进入 scholar.google.com').href, 'https://scholar.google.com/');
  assert.equal(browserTarget('请用浏览器打开谷歌学术').hostname, 'scholar.google.com');
  assert.equal(browserTarget('打开 PubMed').hostname, 'pubmed.ncbi.nlm.nih.gov');
  assert.equal(browserTarget('打开中国知网').hostname, 'www.cnki.net');
  assert.equal(browserTarget('请帮我访问 example.museum').hostname, 'example.museum');
  assert.equal(browserTarget('Open the website https://archive.example.invalid/').href, 'https://archive.example.invalid/');
  assert.equal(browserTarget('用浏览器打开本地 localhost:3000').href, 'http://localhost:3000/');
});

test('mentions, instructions about code, slash commands and compound tasks are not direct navigation', () => {
  for (const input of [
    '亚马逊', 'https://docs.example.invalid', '别用浏览器打开亚马逊', '帮我写一个用浏览器打开亚马逊的脚本',
    '用浏览器打开亚马逊并搜索手机', '打开亚马逊，帮我比价', '用浏览器打开亚马逊\n然后下载文件',
    '打开 README.md', 'Open index.html', '打开本地目录', '请解释 open https://example.invalid',
    '打开 package.json', '打开 test.config.js', 'Open app.py', '打开图书馆网站帮我找一篇论文',
    '用浏览器打开 index.html', '打开 C:\\docs\\notes.txt', '用浏览器打开 ./preview.html',
    '打开 https://example.invalid/，然后告诉我标题', '用浏览器打开 https://example.invalid/并登录',
    '打开https://example.invalid，帮我截图。', '在浏览器中打开 ../index.htm', '用浏览器打开 @page.html',
    '打开知网帮我登录', '用浏览器打开 https://example.invalid/，自己登录后帮我搜索论文',
    'open https://example.invalid and find a price', '/review 打开 https://example.invalid',
    '请打开 @文件', '用浏览器打开 https://example.invalid 后截图', '打开 https://example.invalid\n总结页面'
  ]) assert.equal(browserTarget(input), null, input);
});

test('a user who explicitly wants to sign in personally can hand off a site without starting an agent', () => {
  for (const input of ['打开知网，我自己登录。', '打开知网让我登录', '请帮我用浏览器打开知网，我来登录', '打开知网，让我自己登录。']) {
    assert.equal(browserTarget(input).hostname, 'www.cnki.net');
  }
  assert.equal(browserTarget('打开浏览器，访问 https://library.example.edu，我自己登录').hostname, 'library.example.edu');
  assert.equal(browserTarget('Open https://library.example.edu so I can sign in').hostname, 'library.example.edu');
  assert.throws(() => browserTarget('打开学校图书馆，我自己登录'), /完整网址/);
  assert.throws(() => browserTarget('用浏览器打开未知的文献数据库，我自己登录'), /完整网址/);
  assert.equal(browserTarget('打开 https://example.invalid/我自己登录').pathname, encodeURI('/我自己登录'));
  assert.equal(browserTarget('打开 https://example.invalid/请让我登录').pathname, encodeURI('/请让我登录'));
  assert.equal(browserTarget('请打开知网，登录后帮我查询并下载资料'), null);
});

test('unsupported protocols, credentials, malformed addresses and shell syntax fail closed', () => {
  for (const url of [
    'file:///tmp/a', 'javascript:alert(1)', 'data:text/html,hi', 'smb://example.invalid/a',
    'vscode://file/tmp/x', 'https://user:pass@example.invalid', 'https://user@example.invalid',
    'https://example.invalid\\@another.invalid', 'https:///example.invalid', 'https://', 'https://bad_host.invalid',
    'https://example.invalid/\u0000abc', 'https://example.invalid/\u202Eabc', 'https://example.invalid/$(echo)',
    'https://example.invalid/;open', 'https://example.invalid/' + 'x'.repeat(2200),
    'https://@example.invalid', 'https://-bad.invalid/', 'https://example.invalid/%0d%0afoo', 'https://%65xample.invalid/'
  ]) assert.throws(() => browserTarget('用浏览器打开 ' + url), /网址|链接/, url.slice(0, 60));
});

test('explicitly named unknown sites ask for a URL instead of silently sending a guess or credentials elsewhere', () => {
  for (const name of ['用浏览器打开某大学图书馆', '用浏览器打开某某门户网站', '请打开某某大学官网']) {
    assert.throws(() => browserTarget(name), /完整网址/);
  }
  for (const input of ['打开 https://example.invalid/?access_token=fake', '打开 https://sample.invalid/login#password=fake',
    '打开 https://example.invalid/?api_key=example', '打开 https://example.invalid/?%74oken=fixture']) {
    assert.throws(() => browserTarget(input), /凭据/);
  }
});
