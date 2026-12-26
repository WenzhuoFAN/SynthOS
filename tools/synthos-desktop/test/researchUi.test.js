'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { researchIntent } = require('../src/ui/research');

test('research shortcuts route explicit commands and suggest local help without hijacking unrelated work', () => {
  assert.deepEqual(researchIntent('/papers'), { tab: 'local', command: true });
  assert.deepEqual(researchIntent('/scholar 城市热岛效应'), { tab: 'online', command: true, query: '城市热岛效应' });
  assert.equal(researchIntent('这个文件夹里有几十个论文，帮我建个表格提取一下信息').tab, 'local');
  assert.equal(researchIntent('文件夹里有几十篇论文，请帮我建个表格提取信息，还有在网上帮我找文献').tab, 'local');
  assert.equal(researchIntent('搜索关于树木降温的文献，汇总成表格').tab, 'online');
  assert.equal(researchIntent('在网上帮我找文献').tab, 'online');
  assert.equal(researchIntent('Search for published papers about ice loss').tab, 'online');
  assert.equal(researchIntent('帮我把 PDF 整理成 Excel').tab, 'local');
  assert.equal(researchIntent('Summarize these PDFs in a spreadsheet').tab, 'local');
  assert.equal(researchIntent('汇总一下', ['folder/paper.pdf']).tab, 'local');
  assert.equal(researchIntent('用浏览器打开这个页面'), null);
  assert.equal(researchIntent('/review 文献搜索'), null);
  assert.equal(researchIntent('我写了篇论文'), null);
  assert.equal(researchIntent('/papers-other'), null);
  assert.equal(researchIntent('打开 https://paper.invalid'), null);
});

test('research page uses local assets and text-only rendering; launcher IDs and IPC are wired', () => {
  const read = name => fs.readFileSync(path.resolve(__dirname, '../src', name), 'utf8');
  const html = read('ui/index.html');
  const ui = read('ui/research.js');
  assert.doesNotMatch(ui, /\b(?:innerHTML|outerHTML|insertAdjacentHTML|fetch|eval)\b/);
  for (const match of ui.matchAll(/\$\('([^']+)'\)/g)) assert.ok(html.includes('id="' + match[1] + '"'), match[1]);
  for (const match of ui.matchAll(/\bapi\.(\w+)/g)) assert.ok(read('main/preload.js').includes("'" + match[1] + "'"), match[1]);
  assert.match(read('main/preload.js'), /api\.dropPapers\s*=\s*async/);
  assert.doesNotMatch(read('main/preload.js').split('const api =')[0], /'dropPapers'/);
  assert.ok(html.includes('src="research.js"'));
  assert.ok(html.includes('id="research"'));
  assert.ok(html.includes('id="research-page"'));
  assert.equal(new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1])).size, [...html.matchAll(/\bid="/g)].length);
});
