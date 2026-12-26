'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { version } = require('../../package.json');

const POSIX_ENV_WHITELIST = /^(HOME|USER|LOGNAME|SHELL|PATH|LANG|LC_[A-Z_]+|TMPDIR|SYNTHOS_LOCAL_KEY)$/;
const WIN32_ENV_WHITELIST = /^(HOME|USER|LOGNAME|SHELL|PATH|LANG|LC_[A-Z_]+|TMPDIR|SYNTHOS_LOCAL_KEY|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|USERNAME|HOMEDRIVE|HOMEPATH|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i;

function binaryParts(platform = process.platform) {
  return platform === 'win32'
    ? ['x86_64-pc-windows-msvc', 'bin', 'codex.exe']
    : ['aarch64-apple-darwin', 'bin', 'codex'];
}

function resolveCodexPath({ isPackaged = false, resourcesPath = process.resourcesPath, platform = process.platform } = {}) {
  return process.env.SYNTHOS_CODEX_PATH || path.join(
    isPackaged ? resourcesPath : path.resolve(__dirname, '../../resources'), 'codex', ...binaryParts(platform)
  );
}

function buildChildEnv(baseEnv, extraEnv, { codexPath, codexHome, platform = process.platform } = {}) {
  const cleanEnv = {};
  const merged = { ...baseEnv, ...extraEnv };
  if (platform === 'win32') {
    const seen = new Map();
    let pathValue;
    for (const [key, value] of Object.entries(merged)) {
      if (value === undefined || !WIN32_ENV_WHITELIST.test(key)) continue;
      const lower = key.toLowerCase();
      if (lower === 'path') {
        pathValue = String(value);
        continue;
      }
      if (seen.has(lower)) delete cleanEnv[seen.get(lower)];
      seen.set(lower, key);
      cleanEnv[key] = String(value);
    }
    cleanEnv.CODEX_HOME = codexHome;
    const codexPathDir = path.win32.join(path.win32.dirname(codexPath), '../codex-path');
    const fallbackPath = pathValue ?? baseEnv.Path ?? baseEnv.PATH ?? '';
    cleanEnv.Path = fallbackPath ? codexPathDir + ';' + fallbackPath : codexPathDir;
    return cleanEnv;
  }
  for (const [key, value] of Object.entries(merged)) {
    if (POSIX_ENV_WHITELIST.test(key) && value !== undefined) {
      cleanEnv[key] = String(value);
    }
  }
  cleanEnv.CODEX_HOME = codexHome;
  // The platform package keeps helper binaries alongside the entrypoint.
  cleanEnv.PATH = path.join(path.dirname(codexPath), '../codex-path') + path.delimiter + (cleanEnv.PATH || '/usr/bin:/bin');
  return cleanEnv;
}

function killTreeWin32(pid) {
  return new Promise(resolve => {
    if (!pid) return resolve();
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore', windowsHide: true
    });
    killer.once('error', () => resolve());
    killer.once('close', () => resolve());
  });
}

async function writeCodexConfig(codexHome, { port, model = 'gpt-6.2-sol', platform = process.platform }) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid proxy port');
  await fs.mkdir(codexHome, { recursive: true, mode: 0o700 });
  const windowsSection = platform === 'win32' ? `\n[windows]\nsandbox = "unelevated"\n` : '';
  const config = `model = ${JSON.stringify(model)}
model_provider = "synthos"
model_reasoning_effort = "low"
sandbox_mode = "workspace-write"
check_for_update_on_startup = false
cli_auth_credentials_store = "file"
web_search = "disabled"

[model_providers.synthos]
name = "SynthOS"
base_url = "http://127.0.0.1:${port}/v1"
env_key = "SYNTHOS_LOCAL_KEY"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
# The proxy handles throttling. A dropped stream may already have produced billable output.
request_max_retries = 0
stream_max_retries = 0
stream_idle_timeout_ms = 300000

[features]
# The desktop has no UI for these; dropping them shortens every model request.
sleep_tool = false

[skills]
include_instructions = false

[tools.experimental_request_user_input]
enabled = false

[analytics]
enabled = false

[feedback]
enabled = false

[otel]
exporter = "none"
trace_exporter = "none"
metrics_exporter = "none"

[shell_environment_policy]
exclude = ["SYNTHOS_LOCAL_KEY"]

[sandbox_workspace_write]
network_access = false
writable_roots = []
exclude_tmpdir_env_var = true
exclude_slash_tmp = true
${windowsSection}`;
  await fs.writeFile(path.join(codexHome, 'config.toml'), config, { mode: 0o600 });
}

function descendantPids(pid) {
  if (!pid || process.platform === 'win32') return [];
  try {
    const listing = execFileSync('/bin/ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 1000 });
    const children = new Map();
    for (const line of listing.trim().split('\n')) {
      const [child, parent] = line.trim().split(/\s+/).map(Number);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(child);
    }
    const descendants = [];
    function walk(parent) {
      for (const child of children.get(parent) || []) {
        walk(child);
        descendants.push(child);
      }
    }
    walk(pid);
    return descendants;
  } catch { return []; }
}

function createCodexHost({
  codexPath, codexArgs = [], codexHome, env = {}, onNotification = () => {}, onServerRequest = () => {},
  onExit = () => {}, onStderr = () => {}
}) {
  let child;
  let starting;
  let stopping;
  let nextId = 1;
  const pending = new Map();

  function write(message) {
    if (!child?.stdin.writable) throw new Error('Codex app-server 未运行');
    child.stdin.write(JSON.stringify(message) + '\n');
  }

  function request(method, params = {}, { timeoutMs = 30000 } = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Codex 请求超时：' + method));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { write({ id, method, params }); }
      catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  function receive(line) {
    let message;
    try { message = JSON.parse(line); }
    catch { onStderr('Invalid app-server JSON-RPC message'); return; }
    if (message.method) {
      if (message.id !== undefined) onServerRequest(message.id, message.method, message.params);
      else onNotification(message.method, message.params);
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(Object.assign(new Error(message.error.message), { code: message.error.code, data: message.error.data }));
    else entry.resolve(message.result);
  }

  function start() {
    if (starting) return starting;
    if (stopping) return stopping.then(start);
    if (child) return Promise.resolve();
    starting = (async () => {
      const cleanEnv = buildChildEnv(process.env, env, { codexPath, codexHome });
      const launched = spawn(codexPath, [...codexArgs, 'app-server', '--listen', 'stdio://'], {
        env: cleanEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true
      });
      child = launched;
      const lines = createInterface({ input: launched.stdout, crlfDelay: Infinity });
      lines.on('line', receive);
      launched.stderr.setEncoding('utf8').on('data', onStderr);
      launched.stdin.on('error', () => {});
      let ended = false;
      function exited(code, signal, error) {
        if (ended) return;
        ended = true;
        lines.close();
        if (child === launched) child = null;
        for (const entry of pending.values()) {
          clearTimeout(entry.timer);
          entry.reject(error || new Error('Codex app-server 已退出'));
        }
        pending.clear();
        onExit({ code, signal, error });
      }
      launched.once('error', error => exited(null, null, error));
      launched.once('close', (code, signal) => exited(code, signal));
      const result = await request('initialize', {
        clientInfo: { name: 'synthos_desktop', title: 'SynthOS', version }
      });
      write({ method: 'initialized' });
      return result;
    })().catch(async error => { await stop(); throw error; }).finally(() => { starting = null; });
    return starting;
  }

  function respond(id, result) { write({ id, result }); }
  function respondError(id, code, message) { write({ id, error: { code, message } }); }

  function stop() {
    if (stopping) return stopping;
    if (!child) return Promise.resolve();
    const current = child;
    if (process.platform === 'win32') {
      const pid = current.pid;
      stopping = new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 3000);
        current.once('close', finish);
        void killTreeWin32(pid).then(() => {
          if (current.exitCode !== null || current.signalCode !== null) finish();
        });
      }).finally(() => { stopping = null; });
      return stopping;
    }
    const descendants = descendantPids(current.pid);
    const kill = signal => {
      for (const pid of descendants) {
        try { process.kill(pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
      try {
        if (!current.pid) return;
        process.kill(-current.pid, signal);
      } catch (error) { if (error.code !== 'ESRCH') throw error; }
    };
    stopping = new Promise(resolve => {
      const timer = setTimeout(() => kill('SIGKILL'), 1000);
      current.once('close', () => {
        clearTimeout(timer);
        // Clean up descendants that survived the parent's exit.
        kill('SIGKILL');
        resolve();
      });
      kill('SIGTERM');
    }).finally(() => { stopping = null; });
    return stopping;
  }

  return { start, request, respond, respondError, stop };
}

module.exports = { createCodexHost, writeCodexConfig, resolveCodexPath, buildChildEnv, killTreeWin32 };
