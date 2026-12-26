'use strict';

const { inflateSync } = require('node:zlib');

// Quartz may encode a Chinese character as a single glyph with no ToUnicode
// mapping. PDF.js exposes the span boundaries but drops the /ActualText value.
// Support only one UTF-16 character per marked span, in the page's own stream.
function quartzSpans(stream) {
  const values = [];
  const pattern = /\/Span\s*<<\s*\/ActualText\s*\(((?:\\[0-7]{1,3}|\\[()\\]|[^\\()]){4,6})\)\s*>>\s*BDC/g;
  for (const match of stream.matchAll(pattern)) {
    const raw = match[1].replace(/\\([0-7]{1,3}|[()\\])/g, (_, value) =>
      /^\d/.test(value) ? String.fromCharCode(parseInt(value, 8)) : value);
    const bytes = Buffer.from(raw, 'latin1');
    if (bytes.length !== 4 || bytes.readUInt16BE(0) !== 0xfeff) return [];
    const char = String.fromCharCode(bytes.readUInt16BE(2));
    if (!/^[\p{Script=Han}\p{P}\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(char)) return [];
    values.push(char);
  }
  return values;
}

function quartzReader(data) {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (!bytes.includes('Quartz PDFContext')) return null;
  const tail = bytes.subarray(-96).toString('latin1');
  const offset = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(tail)?.[1]);
  const xref = /^xref\s+0 (\d+)\r?\n/.exec(bytes.subarray(offset, offset + 64).toString('latin1'));
  if (!xref) return () => [];
  function object(num) {
    if (!Number.isSafeInteger(num) || num <= 0 || num >= Number(xref[1])) return null;
    const position = offset + xref[0].length + 20 * num;
    const entry = bytes.subarray(position, position + 20).toString('latin1');
    if (!/^\d{10} 00000 n /.test(entry)) return null;
    const start = Number(entry.slice(0, 10));
    const head = bytes.subarray(start, start + 2048).toString('latin1');
    return head.startsWith(num + ' 0 obj') ? { start, head } : null;
  }
  return ref => {
    if (ref?.gen !== 0) return [];
    const page = object(ref.num);
    if (!page?.head.includes('endobj')) return [];
    const contents = /\/Contents\s+(\d+) 0 R\b/.exec(page.head.split('endobj', 1)[0]);
    const source = object(Number(contents?.[1]));
    if (!source) return [];
    const header = /^\d+ 0 obj\s*<<\s*\/Length (\d+)\s*\/Filter \/FlateDecode\s*>>\s*stream\r?\n/.exec(source.head);
    if (!header || Number(header[1]) > 2 * 1024 * 1024) return [];
    const start = source.start + header[0].length;
    try {
      const stream = inflateSync(bytes.subarray(start, start + Number(header[1])), { maxOutputLength: 4 * 1024 * 1024 });
      return quartzSpans(stream.toString('latin1'));
    } catch { return []; }
  };
}

function pageText(items, spans = null) {
  const glyphs = [];
  let marked = null, uncertain = false;
  for (const item of items) {
    if (spans && item.type === 'beginMarkedContentProps' && item.tag === 'Span') marked = [];
    if (marked && item.str?.trim()) marked.push(item);
    if (marked && item.type === 'endMarkedContent') {
      if (marked.length !== 1 || marked[0].str.trim().length !== 1) uncertain = true;
      else glyphs.push(marked[0]);
      marked = null;
    }
  }
  if (spans && (marked || glyphs.length !== spans.length)) uncertain = true;
  const replacement = new Map();
  if (!uncertain) glyphs.forEach((item, index) => replacement.set(item, spans[index]));
  // TextContent includes explicit spaces. Inserting a space between every
  // font run breaks Chinese labels and splits identifiers such as DOIs.
  const text = items.map((item, index) => {
    if (typeof item.str !== 'string') return '';
    // Quartz font switches can produce a zero-height spacing item before a
    // digit. Ignore only a sub-glyph gap, never a space in the actual text.
    if (spans && item.str === ' ' && item.height === 0 && !item.hasEOL &&
        item.width < items[index - 1]?.height * 0.08 &&
        /\p{Script=Han}$/u.test(items[index - 1]?.str || '') && /^\d/.test(items[index + 1]?.str || '')) return '';
    return (replacement.get(item) ?? item.str) + (item.hasEOL ? '\n' : '');
  })
    .join('').replace(/[\u2f00-\u2fd5\uff61-\uff65]/gu, c => c.normalize('NFKC'))
    .replace(/(?<=[\p{Script=Han}，。：、（]) +(?=[\p{Script=Han}，。：、（）])/gu, '').trim();
  return { text, uncertain };
}

module.exports = { quartzReader, quartzSpans, pageText };
