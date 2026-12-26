'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const ExcelJS = require('exceljs');
const { pdfBytes } = require('./fixtures/pdf.cjs');
const { createResearch } = require('../src/main/research');

const model = 'gpt-6.2-sol';
const mock = { extract: async () => ({ fields: { method: { value: '实地测量', page: 1 } }, model,
  usage: { input_tokens: 124, output_tokens: 16 } }), close: async () => {} };
async function fixture(t, n, options = {}) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'batch-')));
  for (let i = 1; i <= n; i++) await fs.writeFile(path.join(folder, '论文 ' + i + '.pdf'), pdfBytes([[
    'Title: Field investigation ' + i, 'Year: 2023', 'Authors: One, Two', 'DOI: 10.1234/sample.' + i,
    'Abstract: ' + 'A long observation. '.repeat(18), 'Introduction', 'This line must not be included in UI state or sent to a public search engine.'
  ]]));
  const updates = [];
  const study = createResearch({ getModels: () => [model], createModel: () => assert.fail('unexpected AI call'),
    fetchImpl: async () => assert.fail('unexpected online search'), onProgress: data => updates.push(data), ...options });
  t.after(async () => { study.reset(); await fs.rm(folder, { recursive: true, force: true }); });
  return { study, folder, updates };
}

test('dozens of PDFs, a scan and a broken file yield a local, exportable table and per-file errors', async t => {
  const { study, folder, updates } = await fixture(t, 32);
  await fs.writeFile(path.join(folder, 'scan.pdf'), pdfBytes([[]]));
  await fs.writeFile(path.join(folder, 'broken.pdf'), 'invalid');
  const { papers } = await study.add({ folder });
  assert.equal(papers.length, 34);
  assert.equal(papers.filter(p => p.error).length, 2);
  assert.match(papers.find(p => p.name === 'scan.pdf').error, /OCR/);
  assert.ok(papers.every(p => !p.path && !p.pages));
  assert.ok(!JSON.stringify(papers).includes(folder));
  assert.ok(!JSON.stringify(papers).includes('must not be included'));
  assert.ok(updates.some(progress => progress?.total === 34 && progress.done === 34));
  assert.equal((await study.add({ folder })).papers.length, 34);
  const output = path.join(folder, '汇总.xlsx');
  const selection = { papers: papers.map(p => p.id) };
  const saved = await study.save(selection, output);
  assert.match(saved.notice, /论文信息 32 条.*未处理 2 条/);
  await assert.rejects(study.save(selection, output), /已存在/);
  await assert.rejects(study.save(selection, path.join(folder, 'file.sh')), /xlsx/i);
  await assert.rejects(study.save({ papers: ['../secret'] }, output), /选择|失效/);
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(output);
  assert.equal(book.getWorksheet('论文信息').rowCount, 33);
  assert.equal(book.getWorksheet('未处理').rowCount, 3);
  assert.equal(book.getWorksheet('论文信息').getCell('B2').value, 'Field investigation 1');
  assert.equal((await fs.readdir(folder)).length, 35);
});

test('reimport after OCR repairs the failed row in place and preserves completed AI results, even with identical file names', async t => {
  let calls = 0;
  const { study, folder } = await fixture(t, 1, { createModel: () => ({ ...mock, async extract() {
    calls++;
    return mock.extract();
  } }) });
  const subfolder = path.join(folder, 'recovered');
  await fs.mkdir(subfolder);
  const pathToScan = path.join(subfolder, '论文 1.pdf');
  await fs.writeFile(pathToScan, pdfBytes([[]]));
  const first = await study.add({ folder });
  const scan = first.papers.find(row => row.error);
  assert.match(scan.name, /^recovered\//);
  const good = first.papers.find(row => !row.error);
  await study.extract({ ids: [good.id], model, keys: ['method'] }, async () => true);
  await fs.writeFile(pathToScan, pdfBytes([['Title: Recovered', 'Year: 2022', 'Abstract: ' + 'Survey. '.repeat(45)]]));
  const recovered = await study.add({ paths: [pathToScan] });
  assert.equal(recovered.papers.length, 2);
  const retry = recovered.papers.find(row => row.id === scan.id);
  assert.equal(retry.name, scan.name);
  assert.equal(retry.error, undefined);
  assert.equal(retry.fields.title.value, 'Recovered');
  const again = await study.add({ folder });
  assert.equal(again.papers.find(row => row.id === good.id).fields.method.value, '实地测量');
  assert.equal(calls, 1);
  assert.match(again.notice, /跳过 2/);
});

test('short papers with explicit metadata remain readable and distinguishable from scans', async t => {
  const { study, folder } = await fixture(t, 0);
  await fs.writeFile(path.join(folder, 'short.pdf'), pdfBytes([['Title: Short article', 'Authors: Research Group', 'DOI: 10.1010/short']]));
  const { papers: [row] } = await study.add({ folder });
  assert.equal(row.error, undefined);
  assert.match(row.textWarning, /文字较少/);
  assert.equal(row.fields.title.value, 'Short article');
  assert.equal(row.fields.doi.value, '10.1010/short');
});

test('only confirmed files, fields and an entitled model can be sent, and completed extractions are not charged again', async t => {
  let requests = 0, refreshed = 0;
  const { study, folder } = await fixture(t, 2, {
    createModel: () => ({ ...mock, async extract(args) {
      requests++;
      assert.equal(args.pages.length, 1);
      assert.deepEqual(args.columns.map(c => c.key), ['method']);
      assert.ok(args.pages[0].text.includes('investigation 1'));
      return mock.extract(args);
    } }), onBilled: () => { refreshed++; }
  });
  const { papers } = await study.add({ folder });
  const selected = { ids: [papers[0].id], keys: ['method'], model };
  await assert.rejects(study.extract({ ...selected, model: 'claude-revoked' }, async () => true), /模型/);
  await assert.rejects(study.extract({ ...selected, ids: ['unknown'] }, async () => true), /失效/);
  await study.extract(selected, async detail => { assert.equal(detail.count, 1); assert.ok(detail.chars > 200); return false; });
  assert.equal(requests, 0);
  const enriched = await study.extract(selected, async () => true);
  assert.equal(enriched.papers[0].fields.method.value, '实地测量');
  assert.equal(enriched.papers[1].fields.method, undefined);
  assert.equal(enriched.usage.input_tokens, 124);
  assert.equal(refreshed, 1);
  await study.extract(selected, async () => assert.fail('already done'));
  assert.equal(requests, 1);
  study.reset();
  assert.equal(study.state().papers.length, 0);
  await assert.rejects(study.extract(selected, async () => true), /失效/);
});

test('one selection with byte-identical copies only sends a single request per original and keeps separate citations', async t => {
  let calls = 0;
  const { study, folder } = await fixture(t, 2, { createModel: () => ({ ...mock, async extract(args) {
    calls++;
    return mock.extract(args);
  } }) });
  const name = '论文 1.pdf';
  await fs.mkdir(path.join(folder, '下载'));
  await fs.copyFile(path.join(folder, name), path.join(folder, '下载', name));
  const { papers } = await study.add({ folder });
  assert.equal(papers.length, 3);
  assert.ok(!JSON.stringify(papers).includes('fingerprint'));
  const input = { ids: papers.map(p => p.id), model, keys: ['method'] };
  const result = await study.extract(input, async detail => {
    assert.equal(detail.count, 2);
    assert.equal(detail.duplicates, 1);
    assert.equal(detail.chars, papers.filter(p => !p.name.includes('/')).reduce((n, p) => n + p.chars, 0));
    return true;
  });
  assert.equal(calls, 2);
  assert.equal(result.usage.input_tokens, 248);
  assert.ok(result.papers.every(p => p.fields.method?.value === '实地测量'));
  assert.match(result.notice, /副本/);
  await study.extract(input, async () => assert.fail('already processed'));
  const file = path.join(folder, 'table.xlsx');
  await study.save({ papers: input.ids }, file);
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(file);
  const evidence = book.getWorksheet('页码依据').getSheetValues().filter(row => row?.[2] === '研究方法');
  assert.equal(evidence.length, 3);
  assert.deepEqual(evidence.map(row => row[1]).sort(), papers.map(p => p.name).sort());
});

test('identical copies share a failure and a later retry without dropping rows', async t => {
  let attempts = 0;
  const { study, folder } = await fixture(t, 1, { createModel: () => ({ ...mock, async extract() {
    if (!attempts++) throw new Error('余额不足');
    return mock.extract();
  } }) });
  await fs.copyFile(path.join(folder, '论文 1.pdf'), path.join(folder, '副本.pdf'));
  const { papers } = await study.add({ folder });
  const run = () => study.extract({ ids: papers.map(p => p.id), model, keys: ['method'] }, async () => true);
  const failed = await run();
  assert.equal(attempts, 1);
  assert.ok(failed.papers.every(row => row.aiError === '余额不足'));
  const done = await run();
  assert.equal(attempts, 2);
  assert.ok(done.papers.every(row => !row.aiError && row.fields.method));
});

test('the first quota failure ends the batch, preserves good rows and retries only incomplete rows', async t => {
  let calls = 0;
  const { study, folder } = await fixture(t, 4, { createModel: () => ({ ...mock, async extract() {
    if (++calls === 2) throw Object.assign(new Error('套餐额度已用完'), { code: 'USAGE_LIMIT_EXCEEDED' });
    return mock.extract();
  } }) });
  const { papers } = await study.add({ folder });
  const input = { ids: papers.map(p => p.id), keys: ['method'], model };
  const partial = await study.extract(input, async () => true);
  assert.equal(calls, 2);
  assert.match(partial.notice, /额度已用完/);
  assert.equal(partial.papers.filter(p => p.fields.method).length, 1);
  assert.equal(partial.papers.filter(p => p.aiError).length, 3);
  assert.equal(partial.progress, null);
  const done = await study.extract(input, async detail => detail.count === 3);
  assert.equal(calls, 5);
  assert.ok(done.papers.every(p => p.fields.method && !p.aiError));
});

test('stop and account reset invalidate pending calls without exporting or resurrecting old documents', async t => {
  let release;
  const { study, folder } = await fixture(t, 2, { createModel: () => ({ ...mock, extract: () => new Promise(resolve => { release = resolve; }) }) });
  const { papers } = await study.add({ folder });
  const pending = study.extract({ ids: papers.map(p => p.id), keys: ['method'], model }, async () => true);
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(study.add({ folder }), /正在/);
  study.cancel();
  release(await mock.extract());
  const cancelled = await pending;
  assert.match(cancelled.notice, /停止/);
  assert.ok(cancelled.papers.every(p => !p.fields.method));
  const late = study.extract({ ids: papers.map(p => p.id), keys: ['method'], model }, async () => true);
  await new Promise(resolve => setImmediate(resolve));
  study.reset();
  release(await mock.extract());
  await assert.rejects(late, /结束|失效/);
  assert.deepEqual(study.state().papers, []);
  assert.equal(study.state().progress, null);
});

test('evidence is opt-in, bound to the selected document and cleared with account changes', async t => {
  const { study, folder } = await fixture(t, 0);
  const file = path.join(folder, 'PDF with two pages.pdf');
  study.bind('first@example.invalid');
  await fs.writeFile(file, pdfBytes([['Title: Water', ...Array(10).fill('Long chapter about water.')], ['Evidence on page two']]));
  const { papers: [paper] } = await study.add({ folder });
  assert.ok(!JSON.stringify(paper).includes('Evidence on page two'));
  assert.equal(study.page(paper.id, 1).next, 2);
  assert.equal(study.page(paper.id, 2).previous, 1);
  assert.match(study.page(paper.id, 2).text, /Evidence on page two/);
  assert.throws(() => study.page(file, 1), /失效/);
  assert.throws(() => study.page(paper.id, '2'), /页码/);
  assert.throws(() => study.page(paper.id, 3), /页码/);
  study.bind('first@example.invalid');
  assert.equal(study.sourcePath(paper.id), file);
  study.bind('second@example.invalid');
  assert.throws(() => study.sourcePath(paper.id), /失效/);
  assert.throws(() => study.page(paper.id, 1), /失效/);
  assert.deepEqual(study.state().papers, []);
});

test('adding more custom fields never overwrites unrelated earlier columns or fills uncited cells', async t => {
  const { study, folder } = await fixture(t, 1, { createModel: () => ({ ...mock, extract: async ({ columns }) => ({
    model, fields: Object.fromEntries(columns.filter(c => c.label !== '温度').map(c => [c.key, { value: c.label + ' 1', page: 1 }]))
  }) }) });
  const { papers: [row] } = await study.add({ folder });
  const run = custom => study.extract({ ids: [row.id], keys: [], custom, model }, async () => true);
  await run('实验材料，温度');
  const result = await run('浓度');
  assert.match(result.papers[0].note, /温度/);
  const output = path.join(folder, 'merged.xlsx');
  await study.save({ papers: [row.id] }, output);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(output);
  const sheet = workbook.getWorksheet('论文信息');
  const cell = label => sheet.getCell(2, sheet.getRow(1).values.indexOf(label)).value;
  assert.equal(cell('实验材料'), '实验材料 1');
  assert.equal(cell('浓度'), '浓度 1');
  assert.equal(cell('温度'), null);
});

test('a stalled account refresh must not delay a balance failure or hold up the next local action', async t => {
  let done;
  const refresh = new Promise(resolve => { done = resolve; });
  const { study, folder } = await fixture(t, 1, { onBilled: () => refresh,
    createModel: () => ({ ...mock, extract: async () => { throw new Error('余额不足'); } }) });
  const { papers } = await study.add({ folder });
  const operation = study.extract({ ids: [papers[0].id], keys: ['method'], model }, async () => true);
  await new Promise(resolve => setImmediate(resolve));
  const progress = study.state().progress;
  done();
  assert.match((await operation).notice, /余额不足/);
  assert.equal(progress, null);
});

test('a personal library address is never persisted or sent to a publication search or a model', async t => {
  const { study } = await fixture(t, 0);
  const portal = address => study.destination({ kind: 'portal', address });
  const before = study.state();
  assert.equal(portal('  library.school.example.edu/resources  '), 'https://library.school.example.edu/resources');
  assert.equal(portal('https://library.example.invalid/资料'), 'https://library.example.invalid/' + encodeURIComponent('资料'));
  for (const invalid of ['', 42, 'http://catalogue.example.edu', 'https://example.invalid/?code=private',
    'https://example.invalid/login#id', 'https://u:p@example.invalid', 'file:///a', 'https://127.0.0.1', 'https://intranet.local']) {
    assert.throws(() => portal(invalid), /机构|网址/);
  }
  assert.deepEqual(study.state(), before);
});

test('search reports partial availability, strips unsafe links and exports selected matches with local papers', async t => {
  const requests = [];
  const { study, folder } = await fixture(t, 1, { fetchImpl: async (href, options) => {
    const url = new URL(href);
    requests.push({ url, options });
    if (url.hostname === 'api.openalex.org') return new Response('', { status: 429 });
    if (url.hostname === 'export.arxiv.org') return new Response('<html>login</html>');
    return Response.json({ message: { items: [
      { title: ['Field study'], URL: 'file:///etc/passwd', DOI: '10.1234/abc', published: { 'date-parts': [[2025]] },
        link: [{ 'content-type': 'application/pdf', URL: 'https://127.0.0.1/doc.pdf' }] },
      { title: ['Field Study'], DOI: '10.1234/ABC' },
      { title: ['Another study'], URL: 'https://user:pass@bad.invalid/' }
    ] } });
  } });
  const { papers } = await study.add({ folder });
  await assert.rejects(study.search({ query: 'abc', sources: ['other'] }), /来源/);
  await assert.rejects(study.search({ query: '  ' }), /关键词/);
  await assert.rejects(study.search({ query: 'a', yearFrom: 2026, yearTo: 2024 }), /年份/);
  assert.equal(requests.length, 0);
  const result = await study.search({ query: 'water & ice' });
  assert.equal(requests.length, 3);
  assert.ok(requests.every(({ options }) => options.redirect === 'error' && !options.headers.Authorization && !options.headers.Cookie));
  assert.deepEqual(result.failedSources.sort(), ['arxiv', 'openalex']);
  assert.equal(result.hits.length, 2);
  assert.equal(result.hits[0].url, 'https://doi.org/10.1234/abc');
  assert.equal(result.hits[0].pdfUrl, '');
  assert.equal(result.hits[1].url, '');
  assert.throws(() => study.destination({ id: result.hits[1].id, kind: 'url' }), /链接/);
  assert.throws(() => study.destination({ id: result.hits[0].id, kind: 'title' }), /链接/);
  assert.equal(study.destination({ id: result.hits[0].id, kind: 'url' }), result.hits[0].url);
  const output = path.join(folder, 'paper-list.xlsx');
  const saved = await study.save({ papers: [papers[0].id], hits: [result.hits[0].id] }, output);
  assert.match(saved.notice, /论文信息 1 条.*文献检索 1 条/);
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(output);
  assert.equal(book.getWorksheet('论文信息').rowCount, 2);
  assert.equal(book.getWorksheet('文献检索').rowCount, 2);
  assert.equal(book.getWorksheet('文献检索').getCell('F2').value, 'https://doi.org/10.1234/abc');
});
