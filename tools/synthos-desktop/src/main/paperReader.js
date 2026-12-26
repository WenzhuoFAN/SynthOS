'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const MAX_FILES = 200;
const MAX_BYTES = 50 * 1024 * 1024;

// Only native selections and the main process's resolved workspace can enter here.
async function collectPapers({ folder, paths }, signal) {
  signal?.throwIfAborted();
  const files = new Map();
  let entries = 0;
  async function add(file, name) {
    if (!/\.pdf$/i.test(file)) return;
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return;
    const real = await fs.realpath(file);
    if (path.relative(file, real) !== '') return;
    files.set(real, { name, path: real, size: stat.size, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs });
    if (files.size > MAX_FILES) throw new Error('一次最多选择 200 篇 PDF，请分批或选择较小的子文件夹');
  }
  async function visit(root, dir) {
    signal?.throwIfAborted();
    if (path.relative(dir, await fs.realpath(dir)) !== '') throw new Error('文件夹路径发生变化，请重新选择');
    for await (const entry of await fs.opendir(dir)) {
      signal?.throwIfAborted();
      if (++entries > 20000) throw new Error('目录过大，请选择更小的论文文件夹');
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.isSymbolicLink()) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(root, file);
      else if (entry.isFile()) await add(file, path.relative(root, file).split(path.sep).join('/'));
    }
  }
  if (folder) {
    const root = await fs.realpath(folder);
    if (root === path.parse(root).root) throw new Error('请选择具体的论文文件夹');
    await visit(root, root);
  } else {
    for (const file of paths) {
      signal?.throwIfAborted();
      await add(file, path.basename(file));
    }
  }
  return [...files.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
}

async function readBytes(file, signal) {
  signal?.throwIfAborted();
  if (file.size > MAX_BYTES) throw new Error('PDF 超过 50 MB，请先拆分');
  if (path.relative(file.path, await fs.realpath(file.path)) !== '') throw new Error('文件路径发生变化，请重新选择');
  const fd = await fs.open(file.path, 'r');
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || ['size', 'dev', 'ino', 'mtimeMs'].some(key => stat[key] !== file[key])) {
      throw new Error('文件已改变，请重新选择');
    }
    const bytes = new Uint8Array(file.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) throw new Error('文件已改变，请重新选择');
      offset += bytesRead;
    }
    return bytes;
  } finally { await fd.close(); }
}

// One sequential, time-bounded PDF worker per batch. Large or corrupt documents
// must not stall Electron's main thread or leave a cancellation waiting on PDF.js.
function createReader() {
  let worker;
  async function close() {
    const previous = worker;
    worker = null;
    await previous?.terminate();
  }

  async function read(file, signal) {
    const bytes = await readBytes(file, signal);
    signal?.throwIfAborted();
    const task = worker ||= new Worker(path.join(__dirname, '../engine/pdfWorker.js'), { resourceLimits: { maxOldGenerationSizeMb: 384 } });
    return new Promise((resolve, reject) => {
      const abort = () => fail();
      const timeout = setTimeout(() => fail('PDF 读取超时，请拆分后重试'), 45000);
      function cleanup() {
        clearTimeout(timeout);
        task.off('message', received);
        task.off('exit', fail);
        task.off('error', fail);
        signal?.removeEventListener('abort', abort);
      }
      function fail(message) {
        cleanup();
        void close();
        reject(signal?.reason || new Error(typeof message === 'string' ? message : 'PDF 读取中断，请检查文件或拆分后重试'));
      }
      function received({ pdf, error }) {
        cleanup();
        if (error) reject(new Error(error));
        else resolve(pdf);
      }
      signal?.addEventListener('abort', abort, { once: true });
      task.once('error', fail);
      task.once('exit', fail);
      task.once('message', received);
      task.postMessage(bytes, [bytes.buffer]);
    });
  }
  return { read, close };
}

module.exports = { collectPapers, createReader, MAX_FILES };
