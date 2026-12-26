'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');
const { commandPolicy } = require('./policy');
const { isDangerousCommand } = require('./work');
const { killTreeWin32 } = require('./codexHost');

function shellPlan(text, platform = process.platform) {
  if (platform === 'win32') {
    return { command: path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell',
      'v1.0', 'powershell.exe'), args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8;', text] };
  }
  return { command: '/bin/zsh', args: ['-f', '-c', text] };
}

function createTerminal({ onEvent, getPreferences = () => ({}) }) {
  const jobs = new Map();
  async function run(id, cwd, text, confirmed = false) {
    if (jobs.has(id)) throw new Error('当前终端已有命令在运行');
    if (typeof text !== 'string' || !text.trim() || text.length > 8192 || text.includes('\0')) throw new Error('命令无效或过长');
    if (!confirmed && (commandPolicy(text, getPreferences()).danger || isDangerousCommand(text, cwd, cwd))) {
      throw Object.assign(new Error('高危命令需要确认'), { code: 'CONFIRM_COMMAND' });
    }
    const { command, args } = shellPlan(text);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(HOME|USER|SHELL|PATH|LANG|LC_[A-Z_]+|TMPDIR|SystemRoot|SystemDrive|WINDIR|ComSpec|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|USERNAME|HOMEDRIVE|HOMEPATH|ProgramData|ProgramFiles|ProgramFiles\(x86\))$/i.test(key)));
    const child = spawn(command, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32', env: { ...env, TERM: 'dumb', NO_COLOR: '1' } });
    const job = { child, stopped: false };
    jobs.set(id, job);
    const emit = payload => onEvent({ type: 'terminal', localId: id, ...payload });
    let bytes = 0;
    emit({ start: true, command: text });
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', delta => {
        if (bytes >= 1024 * 1024) return;
        bytes += Buffer.byteLength(delta);
        emit({ delta, error: stream === child.stderr });
        if (bytes >= 1024 * 1024) emit({ delta: '\n输出超过 1 MiB，后续内容已省略。\n' });
      });
    }
    job.done = new Promise(resolve => {
      child.once('error', error => emit({ error: true, delta: error.message }));
      child.once('close', exitCode => {
        clearTimeout(job.timer);
        jobs.delete(id);
        const result = { exitCode, stopped: job.stopped };
        emit({ end: true, ...result });
        resolve(result);
      });
    });
    return job.done;
  }

  async function stop(id) {
    if (id === undefined) return Promise.all([...jobs.keys()].map(key => stop(key)));
    const job = jobs.get(id);
    if (!job) return;
    job.stopped = true;
    if (process.platform === 'win32') await killTreeWin32(job.child.pid);
    else if (job.child.pid) {
      const kill = signal => {
        try { process.kill(-job.child.pid, signal); }
        catch (error) { if (error.code !== 'ESRCH') throw error; }
      };
      kill('SIGTERM');
      job.timer = setTimeout(() => kill('SIGKILL'), 1200);
      job.timer.unref();
    }
    return job.done;
  }
  return { run, stop, running: id => jobs.has(id) };
}

module.exports = { createTerminal, shellPlan };
