'use strict';

const { DEFAULT_COLUMNS, normalizeFields } = require('./extract');

const COLUMNS = [
  ...DEFAULT_COLUMNS.slice(0, 4),
  { key: 'doi', label: 'DOI', description: '本文的数字对象标识符，不要引用参考文献的 DOI' },
  { key: 'abstract', label: '摘要', description: '原文摘要的简短概括' },
  { key: 'keywords', label: '关键词', description: '原文列出的关键词' },
  ...DEFAULT_COLUMNS.slice(4)
];

// Local mode copies explicit labels, never guesses a year from a citation.
const LABELS = {
  title: /^(?:Title|题名|标题|篇名)\s*[:：]\s*(.+)$/iu,
  authors: /^(?:Authors?|作者|著者)\s*[:：]\s*(.+)$/iu,
  year: /^(?:Year|Published(?: online)?|Publication (?:date|year)|发表(?:时间|日期|年份)|出版(?:时间|日期|年)|年份)\s*[:：]?\s*.{0,32}?\b((?:18|19|20)\d{2})\b/iu,
  venue: /^(?:Journal|Conference|Source|期刊(?:名称)?|期刊\/会议|来源|会议)\s*[:：]\s*(.+)$/iu,
  doi: /\b(10\.\d{4,9}\/[-._;()/:a-z0-9]+)/i,
  abstract: /^(?:abstract|摘\s*要)(?:[\s:：.．—-]+(.*))?$/iu,
  keywords: /^(?:key\s*words?|关键词|关键字)(?:[\s:：.．—-]+(.*))?$/iu
};

function localFields({ pages, metadata }) {
  const fields = {};
  outer: for (const { page, text } of pages) {
    if (page > 2) break;
    const lines = text.split(/\r?\n/).map(line => line.replace(/\s+/gu, ' ').trim()).filter(Boolean);
    for (const [index, line] of lines.entries()) {
      if (/^(?:references|bibliography|参考文献)[\s:：]*$/iu.test(line)) break outer;
      for (const [key, pattern] of Object.entries(LABELS)) {
        if (fields[key]) continue;
        const match = pattern.exec(line);
        if (!match) continue;
        let value = match[1] || '';
        if (key === 'doi') value = value.replace(/[.;]+$/, '');
        if (key === 'abstract' || (key === 'keywords' && !value)) {
          for (const next of lines.slice(index + 1, index + (key === 'abstract' ? 15 : 2))) {
            if (/^(?:key\s*words?|关键词|关键字|(?:1[.、]?\s*)?(?:introduction|引言|前言|绪论)|references|参考文献)/iu.test(next)) break;
            value = value ? value + ' ' + next : next;
          }
        }
        if (!value) continue;
        fields[key] = { value: value.slice(0, 4000), page };
      }
    }
  }
  for (const [key, value] of Object.entries(metadata || {})) {
    if (['title', 'authors'].includes(key) && !fields[key] && value && !/^(?:untitled|unknown|anonymous|无标题)$/i.test(value)) {
      fields[key] = { value, page: null };
    }
  }
  const first = pages[0]?.text.split(/\r?\n/).map(line => line.trim()).find(Boolean);
  if (!fields.title && first && first.length >= 4 && first.length <= 240 && !/^(?:https?:|doi|abstract|摘要|references|参考文献)/i.test(first)) {
    fields.title = { value: first, page: pages[0].page, tentative: true };
  }
  return fields;
}

function extractionColumns(keys, custom = '') {
  if (!Array.isArray(keys) || keys.length > COLUMNS.length || !keys.every(key => COLUMNS.some(col => col.key === key))) throw new Error('无效的提取字段');
  if (typeof custom !== 'string' || custom.length > 240 || /[\p{Cc}\p{Cf}]/u.test(custom)) throw new Error('无效的自定义字段');
  const columns = COLUMNS.filter(c => keys.includes(c.key));
  const labels = custom.split(/[,，、]/u).map(label => label.trim()).filter(Boolean);
  if (labels.length > 5) throw new Error('每次最多添加 5 个自定义字段');
  if (new Set(labels).size !== labels.length) throw new Error('请删除重复的自定义字段');
  for (const [index, label] of labels.entries()) {
    if (label.length > 80) throw new Error('单个自定义字段不能超过 80 个字符');
    if (COLUMNS.some(c => c.label === label) || ['文件名', '总页数', '备注'].includes(label)) throw new Error('该自定义字段与现有字段重名');
    columns.push({ key: index ? 'custom_' + index : 'custom', label, description: '按此字段名提取论文中的对应信息' });
  }
  if (!columns.length) throw new Error('请至少选择一个提取字段');
  return columns;
}

function verifiedFields(data, columns, pages) {
  const available = new Set(pages.filter(p => p.text.trim()).map(p => p.page));
  const fields = normalizeFields(data, columns, Math.max(...available));
  return Object.fromEntries(Object.entries(fields).filter(([, field]) =>
    available.has(field.page) && field.value?.trim() && field.value.length <= 8000));
}

function mergeFields(row, columns, result) {
  row.requested ||= [];
  row.customFields ||= [];
  const missing = new Set(row.missing);
  for (const { key, label } of columns) {
    const field = result.fields[key];
    const info = field && { ...field, model: result.model };
    if (key.startsWith('custom')) {
      // Model-side keys are positional. The workbook must keep stable labels
      // across subsequent extractions with a different selection or order.
      let entry = row.customFields.find(item => item.label === label);
      if (!entry) row.customFields.push(entry = { label });
      if (info) entry.info = info;
    } else {
      if (!row.requested.includes(key)) row.requested.push(key);
      if (info) row.fields[key] = info;
    }
    if (field) missing.delete(label);
    else missing.add(label);
  }
  row.missing = [...missing];
  row.note = missing.size ? 'AI 未提供有效页码，留空或保留原值的字段有 ' + row.missing.join('、') : '';
  row.model = result.model;
}

function paperSheets(rows) {
  const custom = [...new Set(rows.flatMap(row => (row.customFields || []).map(item => item.label)))];
  const columns = [...COLUMNS.filter(c => ['title', 'authors', 'year', 'venue', 'doi'].includes(c.key) ||
    rows.some(row => row.fields?.[c.key] || row.requested?.includes(c.key))), ...custom.map(label => ({ key: 'custom', label }))];
  const papers = [], evidence = [], failures = [];
  for (const row of rows) {
    if (row.error || row.aiError) failures.push([row.name, row.error || row.aiError]);
    if (row.error) continue;
    const values = columns.map(({ key, label }) => {
      const field = key === 'custom' ? row.customFields?.find(entry => entry.label === label)?.info : row.fields[key];
      if (!field) return null;
      evidence.push([row.name, label, field.page ?? 'PDF 属性', field.value, field.model || (field.tentative ? '首页首行，待核对' : '本地')]);
      return field.value;
    });
    const note = [row.model, row.fields.title?.tentative && '标题取自首行，待核对', row.truncated && '正文已截取', row.textWarning, row.aiError, row.note].filter(Boolean).join(' · ');
    papers.push([row.name, ...values, row.pageCount, note]);
  }
  const heading = (header, width) => ({ header, width });
  return [
    { name: '论文信息', columns: [heading('文件名', 34), ...columns.map(col => heading(col.label, col.key === 'year' ? 12 : 42)),
      heading('总页数', 12), heading('备注', 40)], rows: papers },
    { name: '页码依据', columns: [heading('文件名', 34), heading('字段', 22), heading('PDF 页码', 16), heading('提取内容', 65), heading('来源', 28)], rows: evidence },
    { name: '未处理', columns: [heading('文件名', 34), heading('原因', 60)], rows: failures }
  ];
}

module.exports = { COLUMNS, localFields, extractionColumns, verifiedFields, mergeFields, paperSheets };
