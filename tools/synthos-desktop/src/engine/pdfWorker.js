'use strict';

const { parentPort } = require('node:worker_threads');
const { createHash } = require('node:crypto');
const { extractPdfText } = require('./pdf');

parentPort.on('message', async bytes => {
  try {
    // Hash the original bytes before PDF.js takes ownership of the buffer.
    // Two long papers with matching excerpts might have different middle pages.
    const fingerprint = createHash('sha256').update(bytes).digest('hex');
    const pdf = await extractPdfText(bytes, { readMetadata: true, maxPages: 200 });
    parentPort.postMessage({ pdf: { ...pdf, fingerprint } });
  } catch (error) {
    // Parser errors can contain paths or document text. Return a safe, actionable reason.
    parentPort.postMessage({ error: error.name === 'PasswordException'
      ? 'PDF 已加密，请在本机解锁并另存后重试' : '无法读取 PDF，请检查文件是否完整' });
  }
});
