'use strict';

const { spawn } = require('node:child_process');
const { createWinCredStore } = require('./credstore-win');
const SERVICE = 'SynthOS Desktop';

function quote(value) {
  if (typeof value !== 'string' || /[\r\n\0]/.test(value)) throw new Error('无效的钥匙串值');
  return '"' + value.replace(/["\\]/g, '\\$&') + '"';
}

function createKeychain({ spawnImpl = spawn, platform = process.platform, dev = false, safeStorage, userDataPath, credFilePath } = {}) {
  if (platform === 'win32') {
    return createWinCredStore({ safeStorage, userDataPath, filePath: credFilePath });
  }
  if (platform !== 'darwin') {
    if (!dev) throw new Error('当前平台不支持系统钥匙串');
    const memory = new Map();
    return {
      get: async account => memory.get(account) ?? null,
      set: async (account, value) => { memory.set(account, value); },
      remove: async account => { memory.delete(account); }
    };
  }

  function run(command) {
    return new Promise((resolve, reject) => {
      const child = spawnImpl('/usr/bin/security', ['-i'], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.stdin.on('error', reject);
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('读取系统钥匙串超时'));
      }, 60000);
      child.on('close', code => {
        clearTimeout(timer);
        if (code === 44 || /could not be found|item not found/i.test(stderr)) return resolve(null);
        if (code !== 0 || /security: (?!>)/i.test(stderr)) return reject(new Error('系统钥匙串操作失败'));
        resolve(stdout.trim());
      });
      child.stdin.end(command + '\n');
    });
  }

  const args = account => '-a ' + quote(account) + ' -s ' + quote(SERVICE);
  const get = account => run('find-generic-password ' + args(account) + ' -w');
  return {
    get,
    async set(account, value) {
      await run('add-generic-password -U ' + args(account) + ' -w ' + quote(value));
      if (await get(account) !== value) throw new Error('无法保存登录凭据');
    },
    async remove(account) { await run('delete-generic-password ' + args(account)); }
  };
}

module.exports = { createKeychain };
