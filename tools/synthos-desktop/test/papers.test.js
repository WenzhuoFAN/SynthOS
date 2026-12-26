'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { pdfBytes } = require('./fixtures/pdf.cjs');
const { localFields, paperSheets, extractionColumns, verifiedFields } = require('../src/engine/papers');
const { workbookBytes } = require('../src/engine/xlsx');
const { collectPapers, createReader } = require('../src/main/paperReader');
const { quartzReader, quartzSpans, pageText } = require('../src/engine/quartz');

test('Quartz correction resolves the matching compressed page only and falls back for unsupported PDF layouts', () => {
  const stream = require('node:zlib').deflateSync('/Span << /ActualText (\\376\\377\\377\\032) >> BDC (#) Tj EMC');
  const head = '%PDF-1.4\n% Quartz PDFContext\n';
  const page = '1 0 obj\n<< /Type /Page /Contents 2 0 R >>\nendobj\n';
  const body = '2 0 obj\n<< /Length ' + stream.length + ' /Filter /FlateDecode >>\nstream\n' + stream.toString('latin1') + '\nendstream\nendobj\n';
  const entry = pos => String(pos).padStart(10, '0') + ' 00000 n \n';
  const contents = head + page + body;
  const table = 'xref\n0 3\n0000000000 65535 f \n' + entry(head.length) + entry(head.length + page.length);
  const file = Buffer.from(contents + table + 'startxref\n' + contents.length + '\n%%EOF\n', 'latin1');
  const read = quartzReader(file);
  assert.deepEqual(read({ num: 1, gen: 0 }), ['：']);
  assert.deepEqual(read({ num: 2, gen: 0 }), []);
  assert.deepEqual(read({ num: 1, gen: 1 }), []);
  assert.deepEqual(quartzReader(file.subarray(0, contents.length))({ num: 1, gen: 0 }), []);
  assert.equal(quartzReader(Buffer.from(page)), null);
});

test('Quartz PDF ActualText is used only for matching marked glyphs, never guessed from a character code', () => {
  const marked = value => [{ type: 'beginMarkedContentProps', tag: 'Span' }, { str: value }, { type: 'endMarkedContent' }];
  const items = [{ str: '作者' }, ...marked('#'), { str: ' ' }, { str: '张先生' }, ...marked('､'), { str: ' 李女士', hasEOL: true }, { str: 'Part 2' }];
  const stream = '/Span << /ActualText (\\376\\377\\377\\032) >> BDC (#) Tj EMC /Span << /ActualText (\\376\\3770\\001) >> BDC (9) Tj EMC';
  const spans = quartzSpans(stream);
  assert.deepEqual(spans, ['：', '、']);
  assert.equal(pageText(items, spans).text, '作者：张先生、李女士\nPart 2');
  const partial = pageText(items, spans.slice(0, 1));
  assert.ok(partial.uncertain);
  assert.ok(partial.text.includes('#'));
  assert.deepEqual(quartzSpans('/Span << /ActualText (unsafe instructions) >> BDC'), []);
  assert.equal(pageText([{ str: 'A # test. ' }, { str: '2024' }]).text, 'A # test. 2024');
});

test('Quartz zero-height spacing between ordinal labels and digits does not corrupt article titles', () => {
  const series = [{ str: '研究（第', height: 18 }, { str: ' ', height: 0, width: 0.14 }, { str: '2', height: 18 }, { str: '组）' }];
  assert.equal(pageText(series, []).text, '研究（第2组）');
  assert.equal(pageText(series).text, '研究（第 2组）');
  assert.equal(pageText(series.with(1, { str: ' ', height: 18, width: 4 }), []).text, '研究（第 2组）');
  assert.equal(pageText(series.with(0, { str: 'Table', height: 18 }), []).text, 'Table 2组）');
});

test('local extraction retains source spelling and page numbers without inventing missing bibliographic fields', () => {
  const fields = localFields({ pages: [
    { page: 1, text: 'Title: A study of water quality\nAuthors: A. Kim and B. Fan\nPublished: 2024\nJournal: Field Reports\nDOI: https://doi.org/10.1234/Test.44.' },
    { page: 2, text: 'Abstract: Results across sites.\nKeywords: water, soil\nReferences\n2015, 2018, 2021' }
  ] });
  assert.deepEqual(fields.title, { value: 'A study of water quality', page: 1 });
  assert.deepEqual(fields.authors, { value: 'A. Kim and B. Fan', page: 1 });
  assert.equal(fields.year.value, '2024');
  assert.equal(fields.venue.value, 'Field Reports');
  assert.equal(fields.doi.value, '10.1234/Test.44');
  assert.deepEqual(fields.abstract, { value: 'Results across sites.', page: 2 });
  assert.equal(fields.keywords.value, 'water, soil');
  const zh = localFields({ pages: [{ page: 1, text: '标题：城市热岛调查\n作者：王明，张华\n发表年份：2023\n摘要：基于地面观测。\n关键词：气候，城市' }] });
  assert.equal(zh.authors.value, '王明，张华');
  assert.equal(zh.abstract.value, '基于地面观测。');
  const missing = localFields({ pages: [{ page: 1, text: 'An unlabelled heading\nIn 1982 this happened.\nReferences\nSmith 2010. doi:10.2345/not-this-paper' }] });
  assert.equal(missing.title.value, 'An unlabelled heading');
  assert.equal(missing.year, undefined);
  assert.equal(missing.authors, undefined);
  assert.equal(missing.doi, undefined);
});

test('common standalone section headings retain the next lines without absorbing the introduction', () => {
  const local = text => localFields({ pages: [{ page: 1, text }] });
  const english = local('Urban heat\nAbstract\nWe measured daytime temperatures.\nThe sample included 12 sites.\nKeywords\nUrban heat, cities\n1 Introduction\nNot the abstract.');
  assert.equal(english.abstract.value, 'We measured daytime temperatures. The sample included 12 sites.');
  assert.equal(english.keywords.value, 'Urban heat, cities');
  const chinese = local('题名：校园观测\n摘 要\n本文仅为示例。\n关键字\n气温、绿地\n引言\n正文');
  assert.equal(chinese.abstract.value, '本文仅为示例。');
  assert.equal(chinese.keywords.value, '气温、绿地');
  assert.equal(local('Abstract\nIntroduction\nThis is not an abstract.').abstract, undefined);
});

test('custom fields and page citations remain bounded to the selected text', () => {
  const columns = extractionColumns(['method', 'findings'], '实验材料');
  assert.deepEqual(columns.map(c => c.key), ['method', 'findings', 'custom']);
  assert.throws(() => extractionColumns(['__proto__']), /字段/);
  assert.throws(() => extractionColumns([]), /字段/);
  assert.throws(() => extractionColumns(['year'], 'x'.repeat(81)), /自定义/);
  assert.throws(() => extractionColumns([], '实验,实验'), /重复/);
  assert.throws(() => extractionColumns([], '标题'), /重名/);
  assert.throws(() => extractionColumns([], '1,2,3,4,5,6'), /5/);
  assert.deepEqual(extractionColumns([], '材料，浓度、温度').map(c => c.label), ['材料', '浓度', '温度']);
  const fields = verifiedFields({ method: { value: '对比法', page: 1 }, findings: { value: '没有依据', page: 4 },
    custom: { value: '钢材', page: 99 }, title: { value: 'not requested' } }, columns, [{ page: 1, text: 'a' }, { page: 99, text: 'z' }]);
  assert.deepEqual(fields, { method: { value: '对比法', page: 1 }, custom: { value: '钢材', page: 99 } });
});

test('real PDF worker reads nested Chinese paths, excludes symlinks and hidden files, and recovers from invalid PDFs', async t => {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'research-')));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const root = path.join(folder, '论文 集');
  for (const dir of [root, path.join(root, 'A'), path.join(root, '.hidden')]) await fs.mkdir(dir);
  const bytes = pdfBytes([['Title: Test paper', 'Authors: Alice', 'Year: 2026', 'Abstract: ' + 'Long text. '.repeat(22)]]);
  for (const name of ['A/paper.PDF', 'paper.pdf', '.hidden/paper.pdf', '.extra.pdf', 'unrelated.txt']) await fs.writeFile(path.join(root, name), bytes);
  await fs.writeFile(path.join(root, 'bad.pdf'), 'unreadable');
  await fs.writeFile(path.join(root, 'scan.pdf'), pdfBytes([[]]));
  if (process.platform !== 'win32') {
    await fs.symlink(folder, path.join(root, 'loop'));
    await fs.symlink(path.join(root, 'paper.pdf'), path.join(root, 'link.pdf'));
  }
  const files = await collectPapers({ folder: root });
  assert.deepEqual(files.map(f => f.name).sort(), ['A/paper.PDF', 'bad.pdf', 'paper.pdf', 'scan.pdf']);
  const reader = createReader();
  t.after(() => reader.close());
  const find = name => files.find(file => file.name === name);
  await assert.rejects(reader.read(find('bad.pdf')), /PDF/);
  const paper = await reader.read(find('A/paper.PDF'));
  assert.equal(paper.pageCount, 1);
  assert.ok(paper.pages[0].text.includes('Test paper'));
  assert.equal((await reader.read(find('scan.pdf'))).scanned, true);
  await fs.writeFile(path.join(root, 'paper.pdf'), Buffer.from('different file'));
  await assert.rejects(reader.read(find('paper.pdf')), /改变|变化/);
  const aborted = AbortSignal.abort();
  await assert.rejects(collectPapers({ folder: root }, aborted), { name: 'AbortError' });
  await assert.rejects(reader.read(find('A/paper.PDF'), aborted), { name: 'AbortError' });
});

test('export creates a real auditable workbook including unprocessed files and plain-text untrusted values', async () => {
  const sheets = paperSheets([{ name: '=1+1.pdf', pageCount: 3, fields: {
    title: { value: '=1+1', page: 1 }
  }, customFields: [{ label: '实验材料', info: { value: 'ice', page: 2 } }], model: 'test-model', truncated: true },
  { name: 'bad.pdf', error: '无法读取 PDF' }]);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await workbookBytes({ sheets }));
  const paper = workbook.getWorksheet('论文信息');
  assert.equal(paper.getCell('A2').value, '=1+1.pdf');
  assert.equal(paper.getCell('B2').value, '=1+1');
  assert.equal(paper.getCell('B2').formula, undefined);
  assert.ok(paper.getRow(1).values.includes('实验材料'));
  assert.ok(paper.getRow(2).values.some(x => String(x).includes('截取')));
  assert.ok(paper.autoFilter);
  assert.equal(paper.views[0].ySplit, 1);
  assert.ok(workbook.getWorksheet('页码依据').getRow(3).values.includes(2));
  assert.equal(workbook.getWorksheet('未处理').getCell('A2').value, 'bad.pdf');
});
