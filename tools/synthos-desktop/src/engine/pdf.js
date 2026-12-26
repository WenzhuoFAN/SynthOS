'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { quartzReader, pageText } = require('./quartz');

async function extractPdfText(filePath, { maxChars = 60000, maxPages = Infinity, readMetadata = false } = {}) {
  if (!Number.isSafeInteger(maxChars) || maxChars < 0) throw new RangeError('Invalid maxChars');
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdfRoot = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const toDirUrl = dir => pathToFileURL(dir).href.replace(/\/?$/, '/');
  const bytes = filePath instanceof Uint8Array ? filePath : new Uint8Array(await fs.readFile(filePath));
  const marked = quartzReader(bytes);
  const loadingTask = getDocument({
    data: marked || Buffer.isBuffer(bytes) ? new Uint8Array(bytes) : bytes,
    cMapUrl: toDirUrl(path.join(pdfRoot, 'cmaps')),
    cMapPacked: true,
    standardFontDataUrl: toDirUrl(path.join(pdfRoot, 'standard_fonts')),
    useSystemFonts: true,
    isEvalSupported: false,
  });
  const pages = [];
  let pageCount;
  const extra = {};
  try {
    const document = await loadingTask.promise;
    pageCount = document.numPages;
    if (readMetadata) {
      const { info } = await document.getMetadata().catch(() => ({}));
      const field = value => typeof value === 'string' ? value.trim().slice(0, 500) : '';
      extra.metadata = { title: field(info?.Title), authors: field(info?.Author) };
    }
    // For unusually large PDFs sample the front and the final two pages. Retain
    // the original numbering so citations never refer to a re-indexed page.
    for (let index = 1; index <= Math.min(maxPages, pageCount); index++) {
      const page = pageCount > maxPages && index > maxPages - 2 ? pageCount - maxPages + index : index;
      const pdfPage = await document.getPage(page);
      const { items } = await pdfPage.getTextContent({ includeMarkedContent: !!marked });
      const { text, uncertain } = pageText(items, marked?.(pdfPage.ref));
      if (uncertain) extra.uncertain = true;
      pages.push({ page, text });
      pdfPage.cleanup();
    }
  } finally {
    await loadingTask.destroy();
  }

  const total = pages.reduce((sum, page) => sum + page.text.length, 0);
  const scanned = total < 200;
  if (total <= maxChars) return { ...extra, pageCount, pages, truncated: pageCount > maxPages, scanned };

  // Keep the beginning and the last two pages even when the text is shortened.
  if (pages.length === 1) {
    const marker = maxChars >= 5 ? '\n…\n' : '';
    const available = maxChars - marker.length;
    const headLength = Math.ceil(available / 2);
    const tailLength = available - headLength;
    const text = pages[0].text.slice(0, headLength) + marker + (tailLength ? pages[0].text.slice(-tailLength) : '');
    return { ...extra, pageCount, pages: [{ page: 1, text }], truncated: true, scanned };
  }

  const tailCount = Math.min(2, pages.length - 1);
  const head = pages.slice(0, -tailCount);
  const tail = pages.slice(-tailCount);
  const headSize = head.reduce((sum, page) => sum + page.text.length, 0);
  const tailSize = tail.reduce((sum, page) => sum + page.text.length, 0);
  const tailBudget = Math.min(tailSize, Math.max(Math.floor(maxChars / 2), maxChars - headSize));
  const tailLengths = tail.map(page => Math.min(page.text.length, Math.floor(tailBudget / tailCount)));
  let remainingTail = tailBudget - tailLengths.reduce((sum, length) => sum + length, 0);
  for (let i = tail.length - 1; i >= 0; i--) {
    const extra = Math.min(remainingTail, tail[i].text.length - tailLengths[i]);
    tailLengths[i] += extra;
    remainingTail -= extra;
  }
  const tailPages = tail.map((page, i) => ({ page: page.page, text: tailLengths[i] ? page.text.slice(-tailLengths[i]) : '' }));

  let remainingHead = maxChars - tailBudget;
  const headPages = [];
  for (const page of head) {
    if (remainingHead <= 0) break;
    const text = page.text.slice(0, remainingHead);
    headPages.push({ page: page.page, text });
    remainingHead -= text.length;
  }
  return { ...extra, pageCount, pages: [...headPages, ...tailPages], truncated: true, scanned };
}

module.exports = { extractPdfText };
