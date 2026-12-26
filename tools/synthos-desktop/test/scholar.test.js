'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { searchLiterature, downloadPdf, exportSearchResults } = require('../src/engine');

const openAlex = { results: [
  { title: 'A Study!', authorships: [{ author: { display_name: 'Alice Doe' } }], publication_year: 2024,
    primary_location: { source: { display_name: 'Journal A' } }, doi: 'https://doi.org/10.123/a',
    best_oa_location: { pdf_url: 'https://example.test/paper.pdf' }, abstract_inverted_index: { world: [1], Hello: [0], again: [2] }, cited_by_count: 20 },
  { title: 'Different Article', publication_year: 2023, cited_by_count: 50, id: 'https://openalex.org/W2' },
] };
const crossref = { message: { items: [
  { title: ['Translated title'], DOI: '10.123/A', published: { 'date-parts': [[2024]] }, 'is-referenced-by-count': 28 },
  { title: ['different article'], DOI: '10.123/b', published: { 'date-parts': [[2023]] }, abstract: '<jats:p>Text &amp; data</jats:p>', 'is-referenced-by-count': 10 },
  { title: ['Third paper'], author: [{ given: 'Bob', family: 'Wu' }], issued: { 'date-parts': [[2022]] }, abstract: '<jats:p>JATS abstract</jats:p>' },
] } };

const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
<entry><title>Third   paper</title><author><name>Bob Wu</name></author><published>2022-02-01T00:00:00Z</published>
<summary>A &amp; B</summary><link rel="alternate" href="https://arxiv.org/abs/2202.00001"/><link type="application/pdf" href="https://arxiv.org/pdf/2202.00001" title="pdf"/></entry>
<entry><title>Another &lt; article</title><author><name>Chen Li</name></author><author><name>A. Smith</name></author>
<published>2023-01-01T00:00:00Z</published><summary>Multiline\nabstract.</summary><arxiv:doi>10.123/d</arxiv:doi><arxiv:journal_ref>Journal D</arxiv:journal_ref>
<link href='https://arxiv.org/pdf/2301.01234' title='pdf' type='application/pdf'/><id>https://arxiv.org/abs/2301.01234</id></entry></feed>`;

async function folderFor(t) {
  const folder = await fs.mkdtemp(path.join(__dirname, 'scholar-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  return folder;
}

test('scholar queries three sources, dedupes by DOI and normalized title, and sorts by citations', async () => {
  const seen = [];
  const items = await searchLiterature({ query: 'AI research', limit: 10, yearFrom: 2022, yearTo: 2024, fetchImpl: async (input, options) => {
    const url = new URL(input);
    seen.push(url.hostname);
    assert.equal(options.headers['User-Agent'], 'SynthOS-Desktop/0.1');
    assert.ok(options.signal instanceof AbortSignal);
    switch (url.hostname) {
      case 'api.openalex.org':
        assert.equal(url.searchParams.get('search'), 'AI research');
        assert.equal(url.searchParams.get('per-page'), '10');
        assert.equal(url.searchParams.get('filter'), 'from_publication_date:2022-01-01,to_publication_date:2024-12-31');
        return Response.json(openAlex);
      case 'api.crossref.org':
        assert.equal(url.searchParams.get('query'), 'AI research');
        assert.equal(url.searchParams.get('rows'), '10');
        assert.equal(url.searchParams.get('filter'), 'from-pub-date:2022-01-01,until-pub-date:2024-12-31');
        return Response.json(crossref);
      case 'export.arxiv.org':
        assert.match(url.searchParams.get('search_query'), /^all:AI research/);
        assert.equal(url.searchParams.get('max_results'), '10');
        return new Response(atom);
      default: assert.fail('unexpected source');
    }
  } });
  assert.equal(seen.length, 3);
  assert.equal(items.length, 4);
  assert.deepEqual(items.map(item => item.citedBy), [50, 28, 0, 0]);
  assert.equal(items[0].doi, '10.123/b');
  assert.equal(items[0].abstract, 'Text & data');
  assert.deepEqual(items[1].authors, ['Alice Doe']);
  assert.equal(items[1].abstract, 'Hello world again');
  assert.equal(items[1].pdfUrl, 'https://example.test/paper.pdf');
  assert.equal(items[2].pdfUrl, 'https://arxiv.org/pdf/2202.00001');
  assert.equal(items[2].abstract, 'JATS abstract');
  assert.deepEqual(items[3].authors, ['Chen Li', 'A. Smith']);
  assert.equal(items[3].venue, 'Journal D');
  assert.equal(items[3].title, 'Another < article');
});

test('scholar tolerates failed sources and rejects when all fail', async () => {
  const items = await searchLiterature({ query: 'research', sources: ['openalex', 'arxiv'], fetchImpl: async url => {
    if (url.includes('openalex')) return new Response('unavailable', { status: 503 });
    return new Response(atom);
  } });
  assert.equal(items.length, 2);
  await assert.rejects(searchLiterature({ query: 'research', fetchImpl: async () => { throw Error('offline'); } }), { name: 'AggregateError' });
});

test('PDF download rejects non-PDF content, unsafe schemes and excessive length', async t => {
  const folder = await folderFor(t);
  const item = { year: 2024, authors: ['Author'], title: 'Paper', pdfUrl: 'https://example.test/paper' };
  await assert.rejects(downloadPdf(item, folder, { fetchImpl: async () => new Response('<html>login</html>', { headers: { 'Content-Type': 'text/html' } }) }), /不是 PDF/);
  await assert.rejects(downloadPdf({ ...item, pdfUrl: 'file:///etc/passwd' }, folder, { fetchImpl: () => assert.fail('unexpected fetch') }), /HTTP/);
  await assert.rejects(downloadPdf(item, folder, { fetchImpl: async () => new Response('%PDF', { headers: { 'Content-Length': String(101 * 1024 * 1024) } }) }), /100 MB/);
  assert.deepEqual(await fs.readdir(folder), []);
});

test('PDF download neutralizes traversal from all filename fields, follows redirects and avoids overwrite', async t => {
  const folder = await folderFor(t);
  const item = { year: '../2024', authors: ['../../author'], title: '..\\../' + '论文'.repeat(80), pdfUrl: 'https://example.test/paper.pdf' };
  const fetchImpl = async (url, options) => {
    assert.equal(options.redirect, 'follow');
    return new Response('%PDF-1.4\n', { headers: { 'Content-Type': 'application/octet-stream' } });
  };
  const first = await downloadPdf(item, folder, { fetchImpl });
  const second = await downloadPdf(item, folder, { fetchImpl });
  for (const result of [first, second]) {
    assert.equal(path.dirname(result.path), folder);
    const filename = path.basename(result.path);
    assert.ok(filename.length <= 120);
    assert.ok(!filename.includes('..') && !filename.includes('\\'));
    assert.equal(await fs.readFile(result.path, 'utf8'), '%PDF-1.4\n');
  }
  assert.notEqual(first.path, second.path);
  assert.match(second.path, /-1\.pdf$/);
});

test('search export writes the requested column order', async t => {
  const folder = await folderFor(t);
  const items = await searchLiterature({ query: 'study', sources: ['openalex'], fetchImpl: async () => Response.json(openAlex) });
  const output = path.join(folder, 'results.xlsx');
  await exportSearchResults(output, items);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(output);
  const sheet = workbook.worksheets[0];
  assert.deepEqual(sheet.getRow(1).values.slice(1), ['标题', '作者', '年份', '期刊/会议', 'DOI', '链接', '全文PDF', '被引次数', '来源', '摘要']);
  assert.equal(sheet.getRow(2).getCell(1).value, 'Different Article');
  assert.equal(sheet.getRow(3).getCell(2).value, 'Alice Doe');
});
