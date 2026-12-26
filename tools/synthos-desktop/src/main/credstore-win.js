'use strict';

const path = require('node:path');
const { randomBytes } = require('node:crypto');

function loadElectron() {
  try {
    const electron = require('electron');
    if (electron && typeof electron === 'object') return electron;
  } catch {
    // Running outside Electron, for example in plain Node tests.
  }
  return null;
}

function loadSafeStorage() {
  const electron = loadElectron();
  return electron && electron.safeStorage ? electron.safeStorage : null;
}

function resolveUserDataPath() {
  try {
    const electron = loadElectron();
    if (electron && electron.app && typeof electron.app.getPath === 'function') {
      const dir = electron.app.getPath('userData');
      if (typeof dir === 'string' && dir.length > 0) return dir;
    }
  } catch {
    // Ignore unavailable Electron app paths.
  }
  return null;
}

function canEncrypt(safeStorage) {
  if (!safeStorage) return false;
  if (typeof safeStorage.isEncryptionAvailable !== 'function') return false;
  if (typeof safeStorage.encryptString !== 'function' || typeof safeStorage.decryptString !== 'function') return false;
  try {
    return !!safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

function requireAccount(account) {
  if (typeof account !== 'string' || account.length === 0) throw new TypeError('account 必须是非空字符串');
}

function requireValue(value) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('value 必须是非空字符串');
}

function createQueue() {
  let tail = Promise.resolve();
  return task => {
    const run = tail.then(task, task);
    tail = run.then(() => {}, () => {});
    return run;
  };
}

function createMemoryStore() {
  const memory = new Map();
  const enqueue = createQueue();
  return {
    get: account => enqueue(async () => {
      requireAccount(account);
      return memory.has(account) ? memory.get(account) : null;
    }),
    set: (account, value) => enqueue(async () => {
      requireAccount(account);
      requireValue(value);
      memory.set(account, value);
    }),
    remove: account => enqueue(async () => {
      requireAccount(account);
      memory.delete(account);
    })
  };
}

function decodeMap(storage, raw) {
  try {
    const decrypted = storage.decryptString(raw);
    const text = typeof decrypted === 'string' ? decrypted : Buffer.from(decrypted).toString('utf8');
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return Object.create(null);
    const map = Object.create(null);
    for (const key of Object.keys(parsed)) {
      if (typeof parsed[key] === 'string') map[key] = parsed[key];
    }
    return map;
  } catch {
    return Object.create(null);
  }
}

function createEncryptedStore({ storage, filePath, fs }) {
  const enqueue = createQueue();

  async function load() {
    let raw;
    try {
      raw = await fs.readFile(filePath);
    } catch (error) {
      if (error && error.code === 'ENOENT') return Object.create(null);
      throw error;
    }
    return decodeMap(storage, raw);
  }

  async function persist(map) {
    const encrypted = storage.encryptString(JSON.stringify(map));
    const data = Buffer.isBuffer(encrypted) ? encrypted : Buffer.from(encrypted);
    if (typeof fs.mkdir === 'function') await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const temporary = filePath + '.' + process.pid + '.' + randomBytes(8).toString('hex') + '.tmp';
    try {
      await fs.writeFile(temporary, data, { mode: 0o600 });
      if (typeof fs.chmod === 'function') {
        try { await fs.chmod(temporary, 0o600); } catch { /* Best effort where POSIX modes are not supported. */ }
      }
      await fs.rename(temporary, filePath);
    } catch (error) {
      try { await fs.unlink(temporary); } catch { /* Ignore cleanup failures. */ }
      throw error;
    }
  }

  async function removeFile() {
    try {
      await fs.unlink(filePath);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
  }

  return {
    get: account => enqueue(async () => {
      requireAccount(account);
      const map = await load();
      return Object.prototype.hasOwnProperty.call(map, account) ? map[account] : null;
    }),
    set: (account, value) => enqueue(async () => {
      requireAccount(account);
      requireValue(value);
      const map = await load();
      map[account] = value;
      await persist(map);
    }),
    remove: account => enqueue(async () => {
      requireAccount(account);
      const map = await load();
      const had = Object.prototype.hasOwnProperty.call(map, account);
      if (had) delete map[account];
      if (Object.keys(map).length === 0) {
        await removeFile();
        return;
      }
      if (had) await persist(map);
    })
  };
}

function createWinCredStore({ safeStorage, userDataPath, filePath, fsImpl } = {}) {
  const storage = safeStorage === undefined ? loadSafeStorage() : safeStorage;
  if (!canEncrypt(storage)) return createMemoryStore();

  let target = null;
  if (typeof filePath === 'string' && filePath.length > 0) {
    target = filePath;
  } else {
    const base = typeof userDataPath === 'string' && userDataPath.length > 0 ? userDataPath : resolveUserDataPath();
    if (base) target = path.join(base, 'credentials.bin');
  }
  if (!target) throw new Error('无法确定 Windows 凭据存储路径');

  const fs = fsImpl || require('node:fs/promises');
  return createEncryptedStore({ storage, filePath: target, fs });
}

module.exports = { createWinCredStore };
