'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { extractPdfText, estimateExtraction, runExtraction, DEFAULT_COLUMNS } = require('../src/engine');

async function folderFor(t) {
  const folder = await fs.mkdtemp(path.join(__dirname, 'extract-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  return folder;
}

const { pdfBytes } = require('./fixtures/pdf.cjs');

function paperLines(marker) {
  return Array.from({ length: 8 }, (_, i) => `${marker} ${i}: Evidence from the scholarly paper and research results.`);
}

const columns = [DEFAULT_COLUMNS[0], DEFAULT_COLUMNS[4]];

function stubGateway(onCall) {
  return { maxConcurrent: 1, chatJSON: async args => {
    onCall(args);
    return { data: { title: { value: 'An Original Title', page: 1 }, question: { value: '研究问题', page: 1 } }, usage: { prompt_tokens: 30, completion_tokens: 20 } };
  } };
}

async function readWorkbook(file) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(file);
  return workbook;
}

test('PDF.js extracts generated PDFs in plain Node and preserves first and last pages on truncation', async t => {
  const folder = await folderFor(t);
  const file = path.join(folder, 'paper.pdf');
  await fs.writeFile(file, pdfBytes(['OPENING', 'MIDDLE1', 'MIDDLE2', 'LAST1', 'LAST2'].map(paperLines)));
  const full = await extractPdfText(file);
  assert.equal(full.pageCount, 5);
  assert.equal(full.scanned, false);
  assert.equal(full.truncated, false);
  assert.match(full.pages[0].text, /OPENING/);
  assert.match(full.pages[4].text, /LAST2/);
  const truncated = await extractPdfText(file, { maxChars: 700 });
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.scanned, false);
  assert.deepEqual(truncated.pages.map(page => page.page), [1, 4, 5]);
  assert.ok(truncated.pages.reduce((n, page) => n + page.text.length, 0) <= 700);
  assert.match(truncated.pages[0].text, /OPENING/);
  assert.match(truncated.pages[1].text, /LAST1/);
  assert.match(truncated.pages[2].text, /LAST2/);

  const single = path.join(folder, 'single.pdf');
  await fs.writeFile(single, pdfBytes([paperLines('SINGLE')]));
  const shortened = await extractPdfText(single, { maxChars: 80 });
  assert.equal(shortened.pages[0].text.length, 80);
  assert.match(shortened.pages[0].text, /^SINGLE 0:/);
  assert.match(shortened.pages[0].text, /research results\.$/);
});

test('extraction writes page references, resumes from cache and invalidates cache when model changes', async t => {
  const folder = await folderFor(t);
  await fs.writeFile(path.join(folder, 'paper.pdf'), pdfBytes([paperLines('ORIGINAL')]));
  const estimate = await estimateExtraction({ folder });
  assert.equal(estimate.files.length, 1);
  assert.equal(estimate.files[0].pageCount, 1);
  assert.ok(estimate.totalChars > 200);
  assert.equal(estimate.estTokens, Math.ceil(estimate.totalChars / 2) + 800);
  let calls = 0;
  const events = [];
  const gateway = stubGateway(({ system, user }) => {
    calls++;
    assert.match(system, /原文语言/);
    assert.match(system, /简体中文/);
    assert.match(user, /\[第1页\]\nORIGINAL/);
  });
  const args = { folder, columns, model: 'm1', gateway, onProgress: event => events.push(event) };
  const first = await runExtraction(args);
  assert.equal(calls, 1);
  assert.equal(first.rows.length, 1);
  assert.deepEqual(first.usage, { prompt_tokens: 30, completion_tokens: 20 });
  assert.ok(events.some(event => event.type === 'item' && event.status === 'ok'));
  const workbook = await readWorkbook(first.outputPath);
  const sheet = workbook.getWorksheet('论文信息');
  assert.deepEqual(sheet.getRow(1).values.slice(1), ['文件名', '标题', '标题页码', '研究问题', '研究问题页码']);
  assert.deepEqual(sheet.getRow(2).values.slice(1), ['paper.pdf', 'An Original Title', 1, '研究问题', 1]);
  assert.equal(workbook.getWorksheet('未处理').rowCount, 1);
  events.length = 0;
  const second = await runExtraction(args);
  assert.equal(calls, 1);
  assert.deepEqual(second.rows, first.rows);
  assert.deepEqual(second.usage, { prompt_tokens: 0, completion_tokens: 0 });
  assert.ok(events.some(event => event.type === 'item' && event.status === 'cached'));
  await runExtraction({ ...args, model: 'm2' });
  assert.equal(calls, 2);
});

test('scanned and unreadable PDFs fail without a gateway call', async t => {
  const folder = await folderFor(t);
  await fs.writeFile(path.join(folder, 'scan.pdf'), pdfBytes([[]]));
  await fs.writeFile(path.join(folder, 'broken.pdf'), 'not a pdf');
  const estimate = await estimateExtraction({ folder });
  assert.equal(estimate.files.find(file => file.name === 'scan.pdf').scanned, true);
  assert.ok(estimate.files.find(file => file.name === 'broken.pdf').error);
  const events = [];
  const result = await runExtraction({ folder, columns, model: 'm', gateway: stubGateway(() => assert.fail('unexpected gateway call')), onProgress: event => events.push(event) });
  assert.equal(result.rows.length, 0);
  assert.equal(result.failures.length, 2);
  assert.equal(events.filter(event => event.status === 'failed').length, 2);
  assert.match(result.failures.find(file => file.file === 'scan.pdf').reason, /扫描件/);
  const workbook = await readWorkbook(result.outputPath);
  assert.equal(workbook.getWorksheet('未处理').rowCount, 3);
});

test('cancellation stops new requests and writes a partial workbook', async t => {
  const folder = await folderFor(t);
  for (const name of ['a', 'b', 'c']) await fs.writeFile(path.join(folder, `${name}.pdf`), pdfBytes([paperLines(name)]));
  const controller = new AbortController();
  let calls = 0;
  const events = [];
  const result = await runExtraction({ folder, columns, model: 'm', gateway: stubGateway(() => { calls++; }), signal: controller.signal, onProgress: event => {
    events.push(event);
    if (event.status === 'ok') controller.abort();
  } });
  assert.equal(calls, 1);
  assert.equal(result.rows.length, 1);
  assert.equal(result.failures.length, 2);
  assert.equal(events.filter(event => event.status === 'skipped').length, 2);
  const workbook = await readWorkbook(result.outputPath);
  assert.equal(workbook.getWorksheet('论文信息').rowCount, 2);
  assert.equal(workbook.getWorksheet('未处理').rowCount, 3);
});
