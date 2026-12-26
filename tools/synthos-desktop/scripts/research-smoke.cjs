'use strict';

// All publications, consent decisions, provider replies and model usage here
// are synthetic. Only PDF parsing, UI, IPC and .xlsx I/O run for real.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { dialog } = require('electron');
const { pdfBytes } = require('../test/fixtures/pdf.cjs');

const queries = [], requests = [];
const titles = ['Urban heat and park access', 'Street trees and summer temperatures', 'Cooling effects of green roofs',
  'Mapping heat exposure in dense cities', 'Urban form and thermal comfort'];
const ref = n => '10.1234/demo.' + n;

async function fetchLiterature(href, options) {
  const url = new URL(href);
  assert.equal(options.credentials, 'omit');
  assert.equal(options.headers.Authorization, undefined);
  queries.push(url.hostname);
  if (url.hostname === 'api.openalex.org') return Response.json({ results: [
    { title: titles[0], doi: ref(0), publication_year: 2025, cited_by_count: 48 }
  ] });
  if (url.hostname === 'api.crossref.org') return Response.json({ message: { items: titles.map((title, i) => ({
    title: [title], published: { 'date-parts': [[2025 - i]] }, DOI: ref(i), 'container-title': ['Example Urban Studies'],
    author: [{ given: 'A.', family: 'Chen' }, { given: 'L.', family: 'Park' }], 'is-referenced-by-count': 42 - i * 4,
    abstract: '<jats:p>Test abstract on urban heat, tree cover and neighbourhood cooling.</jats:p>'
  })) } });
  if (url.hostname === 'export.arxiv.org') return new Response('Unavailable', { status: 503 });
  throw new Error('Unexpected research request');
}

async function fetchExtraction(url, options) {
  assert.equal(new URL(url).hostname, '127.0.0.1');
  const body = JSON.parse(options.body);
  requests.push(body);
  assert.deepEqual(body.tools, []);
  const values = ['公园覆盖度与夏季气温有何关系？', '比较实地温度记录', '12 个街区的夏季观测数据', '树荫覆盖率较高的街区在白天更凉爽。', '仅覆盖一个季节'];
  const fields = Object.fromEntries(['question', 'method', 'data', 'findings', 'limitations'].map((key, i) =>
    [key, { value: values[i], page: i < 2 ? 1 : 2 }]));
  return Response.json({ output_text: JSON.stringify(fields), usage: { input_tokens: 810, output_tokens: 123 } });
}

function generatePapers(root) {
  const folder = path.join(root, '观测研究');
  fs.mkdirSync(folder);
  const bytes = i => pdfBytes([[
    'Title: ' + titles[i % titles.length] + (i < titles.length ? '' : ', site ' + (i + 1)),
    'Authors: A. Chen, L. Park', 'Published: ' + (2025 - i % 5),
    'Journal: Example Urban Studies', 'DOI: ' + ref(i),
    'Abstract: The study compares park access, tree cover and summer temperatures.',
    'Keywords: urban heat, tree cover, summer', 'Introduction',
    'The study examines the relationship between green spaces and urban heat.'
  ], ['Methods', 'We compared daytime measurements in twelve neighbourhoods in one summer.',
    'Areas with more shade had lower daytime temperatures at all study sites.']]);
  for (let i = 0; i < 32; i++) fs.writeFileSync(path.join(folder, String(i + 1).padStart(2, '0') + '-sample.pdf'), bytes(i));
  fs.writeFileSync(path.join(folder, '33-扫描件.pdf'), pdfBytes([[]]));
  fs.writeFileSync(path.join(folder, '34-损坏.pdf'), 'Invalid PDF');
  const download = path.join(root, '单独下载的论文.pdf');
  fs.writeFileSync(download, bytes(70));
  return { folder, download };
}

async function run({ win, js, click, wait, input, send, shot, type, layout, delay, root, shots, browserRequests }) {
  const { folder, download } = generatePapers(root);
  const output = path.join(root, '文献整理.xlsx');
  const saved = { showOpenDialog: dialog.showOpenDialog, showMessageBox: dialog.showMessageBox, showSaveDialog: dialog.showSaveDialog };
  const previous = browserRequests.length;
  let allow = false, confirms = 0;
  dialog.showOpenDialog = async (_, opts) => ({ filePaths: [opts.properties.includes('openDirectory') ? folder : download] });
  dialog.showMessageBox = async (_, options) => {
    assert.equal(options.defaultId, 1);
    if (options.buttons[0] === '确认并提取') {
      confirms++;
      if (confirms <= 2) assert.match(options.message, /32 篇/);
      else {
        assert.match(options.message, /将 1 篇/);
        assert.match(options.detail, /2 份相同副本/);
      }
      assert.match(options.detail, /按量余额/);
    }
    return { response: allow ? 0 : 1 };
  };
  dialog.showSaveDialog = async () => ({ filePath: output });
  const profile = await js('synthos.getWorkState().then(s=>s.localId)');
  const checkLayout = async () => {
    await layout();
    assert.deepEqual(await js('Array.from(document.querySelectorAll(".library-scroll,#research-page,.paper-row,.research-actions")).filter(el=>el.clientWidth && el.scrollWidth>el.clientWidth+1).map(el=>el.className)'), []);
  };
  try {
    await input('请帮我把这个文件夹里的论文整理成表格');
    await wait('!document.querySelector("#research-suggestion").hidden');
    await click('#research-suggestion');
    await wait('!document.querySelector("#research-page").hidden');
    await shot('research-start');
    await click('#papers-folder');
    await wait('document.querySelectorAll("#research-list .paper-row").length === 34 && !document.querySelector("#research-export").disabled');
    assert.equal(await js('document.querySelectorAll("#research-list .paper-badge.warning").length'), 2);
    assert.equal(queries.length + requests.length, 0);
    await click('#papers-options summary');
    await click('#papers-extract');
    await wait('document.querySelector("#research-notice").innerText.includes("已取消")');
    assert.equal(requests.length, 0);
    allow = true;
    await click('#papers-extract');
    await wait('document.querySelectorAll("#research-list .paper-badge.ready").length === 32 && !document.querySelector("#papers-extract").disabled');
    assert.equal(requests.length, 32);
    assert.equal(confirms, 2);
    assert.match(await js('document.querySelector("#research-usage").innerText.replace(/,/g, "")'), /25920.*3936/);
    await shot('research-fields');
    await click('#papers-options summary');
    await click('.paper-row summary');
    await wait('document.querySelector(".paper-details")?.innerText.includes("第 2 页")');
    await checkLayout();
    await shot('research-evidence');
    await click('.paper-citation');
    await wait('document.querySelector("#paper-preview").open && document.querySelector("#paper-preview-text").innerText.includes("Urban heat")');
    await click('#paper-preview-next');
    await wait('document.querySelector("#paper-preview-text").innerText.includes("twelve neighbourhoods")');
    await shot('research-page');
    await click('#paper-preview-close');
    await click('#research-issues');
    await wait('document.querySelectorAll(".paper-row").length === 2 && document.querySelector("#research-list").innerText.includes("OCR")');
    await shot('research-issues');
    await click('#research-issues');
    await click('.paper-row summary');
    await click('#papers-options summary');
    assert.ok(await js('document.querySelector("#papers-extract").offsetWidth > 0'));
    await click('#papers-extract');
    await wait('document.querySelector("#research-notice").innerText.includes("无需重复")');
    await click('#papers-options summary');
    assert.equal(requests.length, 32);
    await click('.paper-action');
    await wait('document.querySelector("#scholar-query").value.includes("Urban heat")');
    assert.equal(queries.length, 0);
    await click('#library-close');
    assert.ok(await js('document.querySelector("#prompt").value.includes("论文")'));
    await input('/sch');
    await wait('document.querySelector("#completion-menu button")?.textContent.includes("/scholar")');
    await click('#completion-menu button');
    await send('/scholar urban heat');
    await wait('!document.querySelector("#papers-online").hidden && document.querySelector("#scholar-query").value === "urban heat"');
    await type('#scholar-from', '2020');
    await click('#scholar-search');
    await wait('document.querySelectorAll(".paper-row").length === 5 && document.querySelector("#scholar-sources").innerText.includes("arXiv")');
    assert.equal(queries.length, 3);
    await click('.paper-row summary');
    await wait('document.querySelector(".paper-action")?.textContent.includes("doi.org")');
    await checkLayout();
    await shot('research-search');
    const oldSize = win.getSize();
    const oldTheme = await js('document.documentElement.dataset.theme || "system"');
    await click('[data-theme-value="light"]');
    await wait('document.documentElement.dataset.theme === "light"');
    await checkLayout();
    await shot('research-search-light');
    win.setSize(820, 600);
    await delay(300);
    await checkLayout();
    await shot('research-narrow');
    await click('#papers-tab');
    await click('#papers-options summary');
    await checkLayout();
    await shot('research-fields-light');
    await click('#papers-options summary');
    await click('#scholar-tab');
    await click('.paper-row summary');
    win.setSize(...oldSize);
    await click('[data-theme-value="' + oldTheme + '"]');
    await delay(300);
    await checkLayout();
    allow = false;
    await click('.paper-action');
    await delay(50);
    assert.equal(browserRequests.length, previous);
    allow = true;
    await click('.paper-action');
    await wait('document.querySelector("#app-toast").textContent.includes("交给系统")');
    assert.equal(browserRequests.at(-1), 'https://doi.org/10.1234/demo.0');
    await click('#scholar-portal summary');
    await type('#scholar-address', 'library.school.example.edu/resources');
    await checkLayout();
    await wait('document.querySelector("#app-toast").hidden');
    await shot('research-portal');
    allow = false;
    await click('#scholar-visit');
    await wait('!document.querySelector("#scholar-visit").disabled');
    assert.equal(browserRequests.length, previous + 1);
    allow = true;
    await click('#scholar-visit');
    await wait('document.querySelector("#scholar-address").value === ""');
    assert.equal(browserRequests.at(-1), 'https://library.school.example.edu/resources');
    assert.equal(queries.length, 3);
    assert.equal(requests.length, 32);
    assert.equal(await js('synthos.getResearch().then(r=>JSON.stringify(r).includes("library.school"))'), false);
    await click('#research-export');
    await wait('!document.querySelector("#research-reveal").hidden');
    assert.match(await js('document.querySelector("#research-notice").innerText'), /论文信息 32 条.*未处理 2 条.*文献检索 5 条/);
    const book = new (require('exceljs').Workbook)();
    await book.xlsx.readFile(output);
    assert.equal(book.getWorksheet('论文信息').rowCount, 33);
    assert.equal(book.getWorksheet('文献检索').rowCount, 6);
    assert.equal(book.getWorksheet('未处理').rowCount, 3);
    assert.ok(book.getWorksheet('页码依据').rowCount > 250);
    fs.copyFileSync(output, path.join(shots, 'research-sample.xlsx'));
    await click('#scholar-import');
    await wait('!document.querySelector("#papers-local").hidden && document.querySelectorAll(".paper-row").length === 35');
    await click('#library-close');
    await send('/papers');
    await wait('!document.querySelector("#research-page").hidden && document.querySelectorAll(".paper-row").length === 35');
    await checkLayout();
    const dropped = path.join(root, '拖入论文.pdf');
    fs.copyFileSync(download, dropped);
    async function drop(selector, file) {
      const pos = await js('(()=>{const r=document.querySelector(' + JSON.stringify(selector) + ').getBoundingClientRect(); return {x:r.x+10,y:r.y+16};})()');
      win.webContents.debugger.attach('1.3');
      try {
        for (const type of ['dragEnter', 'dragOver', 'drop']) {
          await win.webContents.debugger.sendCommand('Input.dispatchDragEvent', { type, ...pos,
            data: { items: [], files: [file], dragOperationsMask: 1 } });
        }
      } finally { win.webContents.debugger.detach(); }
    }
    await drop('#research-page', dropped);
    await wait('document.querySelectorAll(".paper-row").length === 36');
    assert.equal(await js('document.querySelectorAll(".attachment-chip").length'), 0);
    assert.equal(await js('synthos.dropPapers(["/not-a-File.pdf"]).then(()=>false,()=>true)'), true);
    assert.equal(requests.length, 32);
    assert.equal(await js('synthos.getWorkState().then(s=>s.localId)'), profile);
    await click('#library-close');
    await drop('#prompt', dropped);
    await wait('document.querySelector(".attachment-chip")?.textContent.includes("拖入论文") && !document.querySelector("#research-suggestion").hidden');
    await click('#research-suggestion');
    await wait('!document.querySelector("#papers-attachments").hidden && !document.querySelector("#papers-attachments").disabled');
    await click('#papers-attachments');
    await wait('document.querySelectorAll(".paper-row").length === 37 && !document.querySelector("#papers-workspace").disabled');
    await click('#papers-workspace');
    await wait('document.querySelector("#research-notice").innerText.includes("跳过 1") && !document.querySelector("#papers-workspace").disabled');
    assert.equal(await js('document.querySelectorAll(".paper-row").length'), 37);
    await click('#papers-options summary');
    await click('#papers-extract');
    await wait('document.querySelector("#research-notice").innerText.includes("2 份相同副本") && document.querySelectorAll(".paper-badge.ready").length === 35');
    assert.equal(confirms, 3);
    await click('#library-close');
    await click('.attachment-chip-remove');
    await wait('!document.querySelector(".attachment-chip")');
    assert.equal(requests.length, 33);
    assert.equal(queries.length, 3);
    console.log('Research UI and IPC: 34 PDF fixtures, opt-in AI, citations, mock search, browser handoff, .xlsx round trip, re-import and 3 copies in one request OK');
  } finally {
    Object.assign(dialog, saved);
  }
}

module.exports = { run, fetchLiterature, fetchExtraction };
