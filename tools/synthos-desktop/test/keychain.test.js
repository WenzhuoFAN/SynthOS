'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { createKeychain } = require('../src/main/keychain');
const { createWinCredStore } = require('../src/main/credstore-win');

test('Keychain passes commands via stdin, verifies writes and removes items', async () => {
  const calls = [];
  let saved = null;
  const spawnImpl = (file, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({ write(chunk, _encoding, callback) {
      const command = chunk.toString();
      calls.push({ file, args, command });
      if (command.startsWith('add-')) saved = 'secret-token';
      else if (command.startsWith('delete-')) saved = null;
      else if (saved) child.stdout.write(saved + '\n');
      else child.stderr.write('The specified item could not be found in the keychain.');
      callback();
      queueMicrotask(() => child.emit('close', 0));
    } });
    return child;
  };
  const keychain = createKeychain({ platform: 'darwin', spawnImpl });
  assert.equal(await keychain.get('refresh'), null);
  await keychain.set('refresh', 'secret-token');
  assert.equal(await keychain.get('refresh'), 'secret-token');
  await keychain.remove('refresh');
  assert.equal(await keychain.get('refresh'), null);
  assert.ok(calls.every(call => call.file === '/usr/bin/security' && call.args.join() === '-i'));
  assert.match(calls[1].command, /"SynthOS Desktop" -w "secret-token"/);
});

test('Non-mac fallback is only available in development', async () => {
  assert.throws(() => createKeychain({ platform: 'linux' }));
  const keychain = createKeychain({ platform: 'linux', dev: true });
  await keychain.set('a', 'b');
  assert.equal(await keychain.get('a'), 'b');
  await keychain.remove('a');
  assert.equal(await keychain.get('a'), null);
});

const CIPHER_MAGIC = Buffer.from('SYNTHOS-TEST-CIPHER:');

function scramble(buffer) {
  const output = Buffer.alloc(buffer.length);
  for (let index = 0; index < buffer.length; index += 1) output[index] = buffer[index] ^ 0x5a;
  return output;
}

function createMockSafeStorage({ available = true } = {}) {
  let encryptCalls = 0;
  return {
    isEncryptionAvailable: () => available,
    encryptString(text) {
      encryptCalls += 1;
      if (typeof text !== 'string') throw new TypeError('plaintext must be a string');
      return Buffer.concat([CIPHER_MAGIC, scramble(Buffer.from(text, 'utf8'))]);
    },
    decryptString(encrypted) {
      const data = Buffer.from(encrypted);
      if (data.length < CIPHER_MAGIC.length || !data.subarray(0, CIPHER_MAGIC.length).equals(CIPHER_MAGIC)) {
        throw new Error('decryption failed');
      }
      return scramble(data.subarray(CIPHER_MAGIC.length)).toString('utf8');
    },
    get encryptCalls() { return encryptCalls; }
  };
}

async function withTempDir(run) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'synthos-credstore-'));
  try {
    await run(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

test('Windows credential store round-trips values and stores ciphertext on disk', async () => {
  await withTempDir(async dir => {
    const safeStorage = createMockSafeStorage();
    const store = createWinCredStore({ safeStorage, userDataPath: dir });
    const file = path.join(dir, 'credentials.bin');
    const session = JSON.stringify({ refreshToken: 'sdr-secret-refresh-token', email: 'user@example.com' });

    assert.equal(await store.get('desktop-session'), null);
    assert.equal(fs.existsSync(file), false);

    await store.set('desktop-session', session);
    assert.equal(await store.get('desktop-session'), session);
    assert.equal(fs.existsSync(file), true);
    assert.deepEqual(await fsp.readdir(dir), ['credentials.bin']);

    const written = await fsp.readFile(file);
    assert.equal(written.includes(Buffer.from('sdr-secret-refresh-token')), false);
    assert.equal(written.includes(Buffer.from('desktop-session')), false);
    assert.equal(written.includes(Buffer.from('refreshToken')), false);
    assert.equal(written.toString('utf8').includes('user@example.com'), false);

    await store.set('second-account', 'another-secret');
    assert.equal(await store.get('desktop-session'), session);
    assert.equal(await store.get('second-account'), 'another-secret');
    const rewritten = await fsp.readFile(file);
    assert.equal(rewritten.includes(Buffer.from('another-secret')), false);
    assert.deepEqual(await fsp.readdir(dir), ['credentials.bin']);

    await store.remove('second-account');
    assert.equal(await store.get('second-account'), null);
    assert.equal(await store.get('desktop-session'), session);
  });
});

test('Windows credential store persists across instances and keychain selects it on win32', async () => {
  await withTempDir(async dir => {
    const safeStorage = createMockSafeStorage();
    const customFile = path.join(dir, 'custom-credentials.bin');
    const first = createWinCredStore({ safeStorage, userDataPath: dir, filePath: customFile });
    await first.set('desktop-session', 'persisted-value');

    const second = createWinCredStore({ safeStorage, userDataPath: dir, filePath: customFile });
    assert.equal(await second.get('desktop-session'), 'persisted-value');
    assert.equal(fs.existsSync(customFile), true);
    assert.equal(fs.existsSync(path.join(dir, 'credentials.bin')), false);

    const viaKeychain = createKeychain({ platform: 'win32', safeStorage, userDataPath: dir, credFilePath: customFile });
    assert.equal(await viaKeychain.get('desktop-session'), 'persisted-value');
    await viaKeychain.set('desktop-session', 'updated-value');
    assert.equal(await second.get('desktop-session'), 'updated-value');

    const defaultStore = createKeychain({ platform: 'win32', safeStorage, userDataPath: dir });
    await defaultStore.set('desktop-session', 'default-path-value');
    assert.equal(await defaultStore.get('desktop-session'), 'default-path-value');
    assert.equal(fs.existsSync(path.join(dir, 'credentials.bin')), true);
    const reloaded = createWinCredStore({ safeStorage, userDataPath: dir });
    assert.equal(await reloaded.get('desktop-session'), 'default-path-value');
  });
});

test('Windows credential store deletes credentials.bin after the last account is removed', async () => {
  await withTempDir(async dir => {
    const store = createWinCredStore({ safeStorage: createMockSafeStorage(), userDataPath: dir });
    const file = path.join(dir, 'credentials.bin');
    await store.set('first', 'one');
    await store.set('second', 'two');
    await store.remove('first');
    assert.equal(fs.existsSync(file), true);
    assert.equal(await store.get('first'), null);
    assert.equal(await store.get('second'), 'two');

    await store.remove('second');
    assert.equal(fs.existsSync(file), false);
    assert.equal(await store.get('second'), null);

    await store.remove('second');
    assert.equal(fs.existsSync(file), false);
  });
});

test('Windows credential store stays in memory and writes nothing when encryption is unavailable', async () => {
  await withTempDir(async dir => {
    const safeStorage = createMockSafeStorage({ available: false });
    const store = createWinCredStore({ safeStorage, userDataPath: dir });
    await store.set('account', 'secret');
    assert.equal(await store.get('account'), 'secret');
    assert.equal(safeStorage.encryptCalls, 0);
    assert.equal(fs.existsSync(path.join(dir, 'credentials.bin')), false);
    assert.deepEqual(await fsp.readdir(dir), []);
    assert.equal(await createWinCredStore({ safeStorage, userDataPath: dir }).get('account'), null);

    const viaKeychain = createKeychain({ platform: 'win32', safeStorage, userDataPath: dir });
    await viaKeychain.set('other', 'value');
    assert.equal(await viaKeychain.get('other'), 'value');
    assert.equal(safeStorage.encryptCalls, 0);
    assert.deepEqual(await fsp.readdir(dir), []);

    await store.remove('account');
    assert.equal(await store.get('account'), null);
    assert.deepEqual(await fsp.readdir(dir), []);

    const withoutApi = createWinCredStore({
      safeStorage: { encryptString() { throw new Error('must not encrypt'); } },
      userDataPath: dir
    });
    await withoutApi.set('account', 'secret');
    assert.equal(await withoutApi.get('account'), 'secret');
    assert.equal(fs.existsSync(path.join(dir, 'credentials.bin')), false);
  });
});

test('Windows credential store returns null for corrupted or undecryptable files', async () => {
  await withTempDir(async dir => {
    const safeStorage = createMockSafeStorage();
    const store = createWinCredStore({ safeStorage, userDataPath: dir });
    const file = path.join(dir, 'credentials.bin');
    await store.set('desktop-session', 'secret-value');
    assert.equal(await store.get('desktop-session'), 'secret-value');

    await fsp.writeFile(file, Buffer.from('garbage-not-encrypted'));
    assert.equal(await store.get('desktop-session'), null);

    await fsp.writeFile(file, safeStorage.encryptString('{not valid json'));
    assert.equal(await store.get('desktop-session'), null);

    await fsp.writeFile(file, safeStorage.encryptString(JSON.stringify(['not', 'an', 'object'])));
    assert.equal(await store.get('desktop-session'), null);

    await store.set('desktop-session', 'recovered');
    assert.equal(await store.get('desktop-session'), 'recovered');
    assert.equal(await store.get('missing'), null);
  });
});

test('Windows credential store rejects invalid account and value arguments', async () => {
  await withTempDir(async dir => {
    const store = createWinCredStore({ safeStorage: createMockSafeStorage(), userDataPath: dir });
    await assert.rejects(() => store.get(''), TypeError);
    await assert.rejects(() => store.set('account', ''), TypeError);
    await assert.rejects(() => store.set('', 'value'), TypeError);
    await assert.rejects(() => store.set('account', 42), TypeError);
    await assert.rejects(() => store.remove(null), TypeError);
    assert.equal(fs.existsSync(path.join(dir, 'credentials.bin')), false);
  });
});
