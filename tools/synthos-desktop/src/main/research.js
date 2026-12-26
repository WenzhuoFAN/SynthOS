'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { collectPapers, createReader, MAX_FILES } = require('./paperReader');
const { webAddress, needsConfirmation } = require('./browser');
const { COLUMNS, localFields, extractionColumns, mergeFields, paperSheets } = require('../engine/papers');
const { searchLiterature, searchSheet } = require('../engine/scholar');
const { workbookBytes } = require('../engine/xlsx');

const SOURCES = ['openalex', 'crossref', 'arxiv'];
const clean = (value, max = 500) => typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, max) : '';

function keywords(value) {
  const query = clean(value, 301);
  if (!query || query.length > 300) throw new Error('请输入 1 到 300 个字符的检索关键词');
  return query;
}

// Search results are untrusted data. Links are only handed to the system after
// a user action, never downloaded, embedded or opened during a search.
function publicLink(value) {
  try {
    if (typeof value !== 'string') return '';
    const url = webAddress(value.replace(/^http:\/\/(arxiv\.org|doi\.org)\//i, 'https://$1/'));
    if (!needsConfirmation(url)) return url.href;
  } catch { /* Discard invalid or credential-bearing URLs. */ }
  return '';
}

function publication(item) {
  const doi = /^10\.\d{4,9}\/[-._;()/:a-z0-9]+$/i.test(item.doi) ? clean(item.doi) : '';
  return {
    id: randomUUID(), title: clean(item.title, 1500), authors: item.authors.map(name => clean(name, 200)).filter(Boolean).slice(0, 150),
    year: Number.isSafeInteger(item.year) ? item.year : null, venue: clean(item.venue), doi,
    url: publicLink(item.url) || (doi && publicLink('https://doi.org/' + doi)), pdfUrl: publicLink(item.pdfUrl),
    citedBy: Number.isSafeInteger(item.citedBy) ? item.citedBy : 0, abstract: clean(item.abstract, 8000), source: item.source
  };
}

function selected(map, ids) {
  if (!Array.isArray(ids) || ids.length > MAX_FILES || ids.some(id => !map.has(id))) throw new Error('选择已失效，请重新勾选');
  return [...new Set(ids)].map(id => map.get(id));
}

function createResearch({ getModels, createModel, fetchImpl = fetch, userAgent, onProgress = () => {}, onBilled = () => {} }) {
  // Keep PDF text in main-process memory for this login only. The renderer
  // receives opaque IDs, page references and display fields, never file handles.
  const documents = new Map(), hits = new Map();
  let current, owner, revision = 0, notice = '', query = '', failedSources = [], exportPath;
  let usage = { input_tokens: 0, output_tokens: 0 };

  function reset() {
    revision++;
    owner = current = exportPath = null;
    documents.clear();
    hits.clear();
    query = notice = '';
    failedSources = [];
    usage = { input_tokens: 0, output_tokens: 0 };
  }
  function bind(email) {
    if (owner !== email) {
      current?.controller.abort();
      reset();
      owner = email;
    }
  }
  function documentFor(id) {
    const doc = documents.get(id);
    if (!doc) throw new Error('文献已移出列表或已失效');
    return doc;
  }
  function page(id, number) {
    const doc = documentFor(id);
    const pages = doc.pages.filter(p => p.text.trim());
    const index = pages.findIndex(p => p.page === number);
    if (index < 0) throw new Error('找不到对应页码的文字');
    return { name: doc.row.name, ...pages[index], previous: pages[index - 1]?.page, next: pages[index + 1]?.page,
      truncated: doc.row.truncated, pageCount: doc.row.pageCount };
  }
  function state() {
    return { columns: COLUMNS, papers: [...documents.values()].map(doc => doc.row), hits: [...hits.values()],
      query, failedSources, notice, progress: current?.progress || null, usage: { ...usage }, exportName: exportPath && path.basename(exportPath) };
  }
  function idle() { if (current) throw new Error('正在处理文献，请稍后再试'); }
  async function run(kind, process) {
    idle();
    const task = { controller: new AbortController() };
    current = task;
    notice = '';
    const { signal } = task.controller;
    function report(done, total, item = '', waitingMs = 0) {
      if (task !== current || signal.aborted) return;
      task.progress = { kind, done, total, item, waitingMs };
      onProgress(task.progress);
    }
    report(0, 0);
    try {
      const summary = await process(signal, report);
      if (task !== current) throw new Error('本次登录已结束');
      notice = summary || '';
    } catch (error) {
      if (task !== current) throw new Error('本次登录已结束');
      if (!signal.aborted) throw error;
      notice = '已停止，已完成的结果仍可导出';
    } finally {
      if (task === current) { current = null; onProgress(null); }
    }
    return state();
  }

  function add(selection) {
    return run('read', async (signal, report) => {
      const files = await collectPapers(selection, signal);
      if (!files.length) throw new Error('没有找到 PDF，请选择文件或包含论文的文件夹');
      // A second selection after OCR or a repair should fill in the same row,
      // without replacing previously extracted work or counting retries twice.
      const paths = new Map([...documents.values()].map(doc => [doc.path, doc.row]));
      const fresh = files.filter(file => !paths.has(file.path) || paths.get(file.path).error);
      const added = fresh.filter(file => !paths.has(file.path)).length;
      if (documents.size + added > MAX_FILES) throw new Error('本次最多保留 200 篇论文，请导出后清空列表再试');
      const reader = createReader();
      let done = 0;
      try {
        for (const file of fresh) {
          signal.throwIfAborted();
          report(done, fresh.length, file.name);
          const previous = paths.get(file.path);
          const row = { id: previous?.id || randomUUID(), name: previous?.name || file.name, fields: {} };
          const doc = { row, path: file.path, pages: [], completed: new Set() };
          try {
            const pdf = await reader.read(file, signal);
            signal.throwIfAborted();
            row.pageCount = pdf.pageCount;
            row.chars = pdf.pages.reduce((n, p) => n + p.text.length, 0);
            row.truncated = pdf.truncated;
            if (pdf.uncertain) row.textWarning = '部分字符编码无法确认，请对照原文件核对';
            const fields = localFields(pdf);
            const labeled = Object.values(fields).filter(field => field.page && !field.tentative);
            if (pdf.scanned && labeled.length < 2) {
              row.error = '文字过少，可能为扫描件。请先 OCR 识别后重新添加';
            } else {
              doc.fingerprint = pdf.fingerprint;
              doc.pages = pdf.pages;
              row.fields = fields;
              if (pdf.scanned) row.textWarning = ['提取的文字较少，请核对原文', row.textWarning].filter(Boolean).join(' · ');
            }
          } catch (error) {
            signal.throwIfAborted();
            row.error = error.code ? '文件无法读取，请检查文件或读取权限' : error.message;
          }
          documents.set(row.id, doc);
          report(++done, fresh.length, file.name);
        }
      } finally { await reader.close(); }
      return '本地读取 ' + done + ' 篇' + (files.length > done ? '，跳过 ' + (files.length - done) + ' 个已添加的文件' : '');
    });
  }

  function extract({ ids, keys, custom, model }, confirm) {
    return run('extract', async (signal, report) => {
      const columns = extractionColumns(keys, custom);
      const config = JSON.stringify([model, columns]);
      if (!getModels().includes(model)) throw new Error('模型不可用，请重新选择');
      const docs = selected(documents, ids).filter(doc => !doc.row.error);
      if (!docs.length) throw new Error('请先选择有可提取文本的 PDF');
      const pending = docs.filter(doc => !doc.completed.has(config));
      if (!pending.length) return '已提取相同字段，无需重复请求';
      // Keep individual source rows. Only share the billable request among
      // identical files that the user actually selected for this extraction.
      const groups = new Map();
      for (const doc of pending) {
        if (!groups.has(doc.fingerprint)) groups.set(doc.fingerprint, { row: doc.row, pages: doc.pages, members: [] });
        groups.get(doc.fingerprint).members.push(doc);
      }
      const queue = [...groups.values()];
      const duplicates = pending.length - queue.length;
      const chars = queue.reduce((n, doc) => n + doc.row.chars, 0);
      const approved = await confirm({ count: queue.length, duplicates, chars, model, labels: columns.map(c => c.label),
        truncated: queue.filter(doc => doc.row.truncated).length });
      signal.throwIfAborted();
      if (approved !== true) return '已取消，未向模型发送论文';
      let done = 0, billed = false;
      const client = createModel(ms => report(done, queue.length, queue[done]?.row.name, ms));
      try {
        for (const { row, pages, members } of queue) {
          signal.throwIfAborted();
          report(done, queue.length, row.name);
          try {
            if (!getModels().includes(model)) throw new Error('模型不可用，请重新选择');
            billed = true;
            const result = await client.extract({ model, columns, pages, signal });
            signal.throwIfAborted();
            for (const key of Object.keys(usage)) usage[key] += Number(result.usage?.[key]) || 0;
            for (const doc of members) {
              mergeFields(doc.row, columns, result);
              delete doc.row.aiError;
              doc.completed.add(config);
            }
            report(++done, queue.length, row.name);
          } catch (error) {
            if (signal.aborted && !current) throw error;
            const message = signal.aborted ? '已停止' : error.message;
            for (const doc of members) doc.row.aiError = message;
            for (const item of queue.slice(done + 1)) {
              for (const doc of item.members) doc.row.aiError = '尚未请求，批处理已停止';
            }
            return message + '。已完成 ' + done + ' / ' + queue.length + ' 篇，可继续提取未完成的论文';
          }
        }
        return 'AI 已处理 ' + done + ' 篇' + (duplicates ? '，另有 ' + duplicates + ' 份相同副本共用结果' : '') + '，请按 PDF 页码核对';
      } finally {
        await client.close();
        if (billed && current?.controller.signal === signal) void Promise.resolve().then(onBilled).catch(() => {});
      }
    });
  }

  function search({ query: term, sources = SOURCES, yearFrom, yearTo, limit = 20 }) {
    return run('search', async signal => {
      const q = keywords(term);
      if (!Array.isArray(sources) || !sources.length || sources.length > SOURCES.length || sources.some(s => !SOURCES.includes(s))) {
        throw new Error('请至少选择一个有效检索来源');
      }
      if ([yearFrom, yearTo].some(y => y != null && (!Number.isInteger(y) || y < 1000 || y > 2100)) ||
          (yearFrom && yearTo && yearFrom > yearTo)) throw new Error('请检查起止年份');
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('检索数量应为 1 到 50 篇');
      let failures;
      const results = await searchLiterature({ query: q, sources, yearFrom, yearTo, limit, fetchImpl, userAgent, signal,
        onSources: list => { failures = list; } });
      signal.throwIfAborted();
      query = q;
      failedSources = failures;
      hits.clear();
      for (const result of results) {
        const item = publication(result);
        hits.set(item.id, item);
      }
      return hits.size ? '找到 ' + hits.size + ' 篇不重复的文献' : '没有匹配的文献，请更换关键词或放宽年份范围';
    });
  }

  function destination({ id, kind, query: term, address }) {
    if (kind === 'scholar') return 'https://scholar.google.com/scholar?q=' + encodeURIComponent(keywords(term));
    if (kind === 'portal') {
      // Only take a home page, never SSO callbacks, tickets, or a search query.
      const home = typeof address === 'string' && address.trim();
      const url = home && !/[?#]/.test(home) && publicLink(/^https:\/\//i.test(home) ? home : 'https://' + home);
      if (!url) throw new Error('请输入学校或机构的 HTTPS 首页网址，请勿粘贴带参数的登录链接');
      return url;
    }
    const link = hits.get(id)?.[kind];
    if (!['url', 'pdfUrl'].includes(kind) || !link) throw new Error('文献链接不可用');
    return link;
  }

  async function save({ papers = [], hits: ids = [] }, output) {
    idle();
    const rows = selected(documents, papers).map(doc => doc.row);
    const matches = selected(hits, ids);
    if (!rows.length && !matches.length) throw new Error('请先选择要导出的文献');
    if (!path.isAbsolute(output) || path.extname(output).toLowerCase() !== '.xlsx' || path.basename(output).includes(':')) {
      throw new Error('请选择 .xlsx 文件');
    }
    const token = revision;
    const sheets = rows.length ? paperSheets(rows) : [];
    if (matches.length) sheets.push(searchSheet(matches));
    const bytes = await workbookBytes({ sheets });
    if (revision !== token) throw new Error('本次登录已结束');
    try {
      await fs.writeFile(output, bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('文件已存在，请换一个名称，以免覆盖原文件');
      throw new Error('无法保存表格，请检查目标文件夹权限和可用空间');
    }
    if (revision !== token) throw new Error('本次登录已结束');
    exportPath = output;
    notice = ['已导出', ...sheets.filter(sheet => sheet.rows.length)
      .map(sheet => sheet.name + ' ' + sheet.rows.length + ' 条')].join(' · ');
    return state();
  }

  return { bind, state, add, extract, search, destination, save, page, sourcePath: id => documentFor(id).path, revision: () => revision,
    reveal: () => exportPath, cancel: () => current?.controller.abort(),
    clear(ids) { idle(); for (const doc of selected(documents, ids)) documents.delete(doc.row.id); notice = ''; return state(); },
    reset() { current?.controller.abort(); reset(); } };
}

module.exports = { createResearch };
