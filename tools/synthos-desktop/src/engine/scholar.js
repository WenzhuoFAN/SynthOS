'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { writeWorkbook } = require('./xlsx');
const { responseText } = require('./response');

const USER_AGENT = 'SynthOS-Desktop/0.1';
const MAX_PDF_BYTES = 100 * 1024 * 1024;

function decodeEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, entity) => {
    if (entity[0] !== '#') return named[entity.toLowerCase()];
    const code = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

function cleanText(text) {
  return typeof text === 'string' ? decodeEntities(text.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim() : '';
}

function normalizedDOI(doi) {
  return typeof doi === 'string' ? doi.trim().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, '').toLowerCase() : '';
}

function normalizedTitle(title) {
  return title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function openAlexAbstract(index) {
  const words = [];
  for (const [word, positions] of Object.entries(index || {})) {
    for (const position of positions) words.push({ word, position });
  }
  return words.sort((a, b) => a.position - b.position).map(({ word }) => word).join(' ');
}

function openAlexUrl(query, limit, yearFrom, yearTo) {
  const url = new URL('https://api.openalex.org/works');
  url.searchParams.set('search', query);
  url.searchParams.set('per-page', limit);
  const filters = [];
  if (yearFrom) filters.push(`from_publication_date:${yearFrom}-01-01`);
  if (yearTo) filters.push(`to_publication_date:${yearTo}-12-31`);
  if (filters.length) url.searchParams.set('filter', filters.join(','));
  return url;
}

function crossrefUrl(query, limit, yearFrom, yearTo) {
  const url = new URL('https://api.crossref.org/works');
  url.searchParams.set('query', query);
  url.searchParams.set('rows', limit);
  const filters = [];
  if (yearFrom) filters.push(`from-pub-date:${yearFrom}-01-01`);
  if (yearTo) filters.push(`until-pub-date:${yearTo}-12-31`);
  if (filters.length) url.searchParams.set('filter', filters.join(','));
  return url;
}

function arxivUrl(query, limit, yearFrom, yearTo) {
  const url = new URL('https://export.arxiv.org/api/query');
  const bounds = yearFrom || yearTo ? ` AND submittedDate:[${yearFrom || '1900'}01010000 TO ${yearTo || '9999'}12312359]` : '';
  url.searchParams.set('search_query', `all:${query}${bounds}`);
  url.searchParams.set('max_results', limit);
  return url;
}

function parseOpenAlex(body) {
  return body.results.map(work => ({
    title: cleanText(work.title || work.display_name),
    authors: (work.authorships || []).map(({ author }) => author?.display_name).filter(Boolean),
    year: work.publication_year ?? null,
    venue: work.primary_location?.source?.display_name || '',
    doi: normalizedDOI(work.doi),
    url: work.primary_location?.landing_page_url || work.doi || work.id || '',
    pdfUrl: work.best_oa_location?.pdf_url || '',
    abstract: openAlexAbstract(work.abstract_inverted_index),
    citedBy: work.cited_by_count || 0,
    source: 'openalex',
  }));
}

function parseCrossref(body) {
  return body.message.items.map(work => ({
    title: cleanText(work.title?.[0]),
    authors: (work.author || []).map(author => author.name || [author.given, author.family].filter(Boolean).join(' ')).filter(Boolean),
    year: (work.published || work['published-print'] || work['published-online'] || work.issued)?.['date-parts']?.[0]?.[0] ?? null,
    venue: cleanText(work['container-title']?.[0]),
    doi: normalizedDOI(work.DOI),
    url: work.URL || (work.DOI ? `https://doi.org/${work.DOI}` : ''),
    pdfUrl: (work.link || []).find(link => /application\/pdf/i.test(link['content-type']))?.URL || '',
    abstract: cleanText(work.abstract),
    citedBy: work['is-referenced-by-count'] || 0,
    source: 'crossref',
  }));
}

function xmlTag(xml, tag) {
  return cleanText(xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}\\s*>`, 'i'))?.[1]);
}

function xmlAttributes(xml) {
  return Object.fromEntries(Array.from(xml.matchAll(/([\w:-]+)\s*=\s*(["'])(.*?)\2/gs), match => [match[1], decodeEntities(match[3])]));
}

function parseArxiv(xml) {
  if (!/<feed(?:\s|>)/i.test(xml) || !/<\/feed\s*>/i.test(xml)) throw new Error('arXiv 返回格式异常');
  return Array.from(xml.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry\s*>/gi), ([, entry]) => {
    const links = Array.from(entry.matchAll(/<link\b([^>]*)>/gi), ([, attrs]) => xmlAttributes(attrs));
    const url = links.find(link => link.rel === 'alternate')?.href || xmlTag(entry, 'id');
    return {
      title: xmlTag(entry, 'title'),
      authors: Array.from(entry.matchAll(/<author(?:\s[^>]*)?>([\s\S]*?)<\/author\s*>/gi), ([, author]) => xmlTag(author, 'name')).filter(Boolean),
      year: Number(xmlTag(entry, 'published').slice(0, 4)) || null,
      venue: xmlTag(entry, 'arxiv:journal_ref') || 'arXiv',
      doi: normalizedDOI(xmlTag(entry, 'arxiv:doi')),
      url,
      pdfUrl: links.find(link => link.title === 'pdf' || link.type === 'application/pdf')?.href || '',
      abstract: xmlTag(entry, 'summary'),
      citedBy: 0,
      source: 'arxiv',
    };
  });
}

const SOURCE_HANDLERS = {
  openalex: { url: openAlexUrl, parse: parseOpenAlex, format: 'json' },
  crossref: { url: crossrefUrl, parse: parseCrossref, format: 'json' },
  arxiv: { url: arxivUrl, parse: parseArxiv, format: 'text' },
};

function mergePaper(target, item) {
  for (const key of ['title', 'year', 'venue', 'doi', 'url', 'pdfUrl', 'abstract']) {
    if (!target[key] && item[key]) target[key] = item[key];
  }
  if (!target.authors.length) target.authors = item.authors;
  target.citedBy = Math.max(target.citedBy, item.citedBy);
}

function dedupe(items) {
  const groups = [];
  for (const item of items) {
    const title = normalizedTitle(item.title);
    const doi = normalizedDOI(item.doi);
    const matches = groups.filter(group => (doi && group.dois.has(doi)) || (title && group.titles.has(title)));
    const group = matches[0] || { paper: { ...item }, dois: new Set(), titles: new Set() };
    if (!matches.length) groups.push(group);
    mergePaper(group.paper, item);
    if (doi) group.dois.add(doi);
    if (title) group.titles.add(title);
    for (const duplicate of matches.slice(1)) {
      mergePaper(group.paper, duplicate.paper);
      for (const alias of duplicate.dois) group.dois.add(alias);
      for (const alias of duplicate.titles) group.titles.add(alias);
      groups.splice(groups.indexOf(duplicate), 1);
    }
  }
  return groups.map(group => group.paper);
}

async function searchLiterature({ query, sources = ['openalex', 'crossref', 'arxiv'], limit = 20, yearFrom, yearTo,
  signal, fetchImpl = fetch, userAgent = USER_AGENT, onSources = () => {} }) {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('检索数量必须为正整数');
  const selected = [...new Set(sources)];
  const searches = selected.map(async source => {
    if (!Object.hasOwn(SOURCE_HANDLERS, source)) throw new Error(`未知检索来源：${source}`);
    const { url, parse, format } = SOURCE_HANDLERS[source];
    const timeout = AbortSignal.timeout(15000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetchImpl(url(query, limit, yearFrom, yearTo).href, {
      headers: { 'User-Agent': userAgent }, signal: requestSignal, credentials: 'omit', redirect: 'error'
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(source + ' HTTP ' + response.status);
    }
    const text = await responseText(response, 8 * 1024 * 1024);
    return parse(format === 'json' ? JSON.parse(text) : text);
  });
  const results = await Promise.allSettled(searches);
  signal?.throwIfAborted();
  onSources(selected.filter((_, index) => results[index].status === 'rejected'));
  const successes = results.filter(result => result.status === 'fulfilled');
  if (!successes.length) throw new AggregateError(results.map(result => result.reason), '所有文献检索来源均失败');
  const papers = successes.flatMap(result => result.value).filter(item => item.title &&
    (!yearFrom || item.year >= yearFrom) && (!yearTo || (item.year !== null && item.year <= yearTo)));
  return dedupe(papers).sort((a, b) => b.citedBy - a.citedBy).slice(0, limit);
}

function searchSheet(items) {
  return { name: '文献检索', columns: [
    { header: '标题', width: 50 }, { header: '作者', width: 35 }, { header: '年份', width: 10 }, { header: '期刊/会议', width: 30 },
    { header: 'DOI', width: 32 }, { header: '链接', width: 45 }, { header: '全文PDF', width: 45 }, { header: '被引次数', width: 12 },
    { header: '来源', width: 16 }, { header: '摘要', width: 80 },
  ], rows: items.map(item => [item.title, item.authors.join(', '), item.year, item.venue, item.doi, item.url, item.pdfUrl, item.citedBy, item.source, item.abstract]) };
}

async function exportSearchResults(filePath, items) {
  await writeWorkbook(filePath, { sheets: [searchSheet(items)] });
}

function safeNamePart(value) {
  return String(value ?? '').normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '-').replace(/\.{2,}/g, '-').replace(/\s+/g, ' ').replace(/^[ .]+|[ .]+$/g, '');
}

function pdfFilename(item, index) {
  const base = [safeNamePart(item.year) || '未知年份', safeNamePart(item.authors?.[0]) || '未知作者', safeNamePart(item.title) || '论文'].join('-');
  const suffix = index ? `-${index}.pdf` : '.pdf';
  let stem = '';
  for (const char of base) {
    if (stem.length + char.length + suffix.length > 120 || Buffer.byteLength(stem + char + suffix) > 250) break;
    stem += char;
  }
  return stem.replace(/[ .]+$/g, '') + suffix;
}

function httpUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅支持 HTTP 或 HTTPS 的 PDF 链接');
  return url;
}

async function readPdf(response, signal) {
  if (Number(response.headers?.get('content-length')) > MAX_PDF_BYTES) {
    await response.body?.cancel?.();
    throw new Error('PDF 文件超过 100 MB');
  }
  const chunks = [];
  let size = 0;
  const stream = response.body || [new Uint8Array(await response.arrayBuffer())];
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    size += chunk.byteLength;
    if (size > MAX_PDF_BYTES) throw new Error('PDF 文件超过 100 MB');
    chunks.push(Buffer.from(chunk));
  }
  const bytes = Buffer.concat(chunks, size);
  const contentType = response.headers?.get('content-type') || '';
  if (!size || (!/^application\/pdf(?:\s*;|\s*$)/i.test(contentType) && !bytes.subarray(0, 4).equals(Buffer.from('%PDF')))) {
    throw new Error('下载内容不是 PDF 文件');
  }
  return bytes;
}

async function downloadPdf(item, folder, { signal, fetchImpl = fetch } = {}) {
  signal?.throwIfAborted();
  const url = httpUrl(item.pdfUrl || item.url);
  const response = await fetchImpl(url.href, { redirect: 'follow', headers: { 'User-Agent': USER_AGENT }, signal });
  signal?.throwIfAborted();
  if (!response.ok) throw new Error(`PDF 下载失败（HTTP ${response.status}）`);
  if (response.url) httpUrl(response.url);
  const bytes = await readPdf(response, signal);
  const directory = path.resolve(folder);
  for (let index = 0; ; index++) {
    signal?.throwIfAborted();
    const filePath = path.join(directory, pdfFilename(item, index));
    let handle;
    try {
      handle = await fs.open(filePath, 'wx');
    } catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    try {
      await handle.writeFile(bytes, { signal });
      await handle.close();
      return { path: filePath };
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.rm(filePath, { force: true });
      throw error;
    }
  }
}

module.exports = { searchLiterature, searchSheet, exportSearchResults, downloadPdf };
