'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const os = require('node:os');

function editorChoices({ platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  const editors = [
    { id: 'vscode', name: 'VS Code', darwin: 'Visual Studio Code.app', win32: ['Microsoft VS Code', 'Code.exe'] },
    { id: 'cursor', name: 'Cursor', darwin: 'Cursor.app', win32: ['Cursor', 'Cursor.exe'] }
  ];
  return editors.flatMap(editor => {
    const candidates = platform === 'win32'
      ? [env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Programs'), env.ProgramFiles, env['ProgramFiles(x86)']]
        .filter(Boolean).map(dir => path.win32.join(dir, ...editor.win32))
      : ['/Applications', path.join(os.homedir(), 'Applications')].map(dir => path.join(dir, editor.darwin));
    const executable = candidates.find(exists);
    return executable ? [{ id: editor.id, name: editor.name, executable }] : [];
  });
}

function openPlan(target, folder, options = {}) {
  const win = (options.platform || process.platform) === 'win32';
  if (target === 'terminal') {
    if (win) return { command: path.win32.join((options.env || process.env).SystemRoot || 'C:\\Windows',
      'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ['-NoLogo', '-NoExit'], cwd: folder };
    return { command: '/usr/bin/open', args: ['-a', 'Terminal', folder] };
  }
  if (!['vscode', 'cursor', 'editor'].includes(target)) throw new Error('无效的打开方式');
  const editor = editorChoices(options).find(entry => target === 'editor' || entry.id === target);
  if (!editor) throw new Error('未检测到编辑器，请先安装 VS Code 或 Cursor');
  return win ? { command: editor.executable, args: [folder] } :
    { command: '/usr/bin/open', args: ['-a', editor.executable, folder] };
}

async function openIn(target, folder) {
  const plan = openPlan(target, folder);
  await new Promise((resolve, reject) => {
    const child = spawn(plan.command, plan.args, { cwd: plan.cwd, detached: true, stdio: 'ignore', windowsHide: false });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

async function searchFiles(workspace, query) {
  if (typeof query !== 'string' || query.length > 180) return [];
  const skip = new Set(['.git', 'node_modules', '.venv', '.cache', '.next', '__pycache__']);
  const needle = query.toLowerCase().replaceAll('\\', '/');
  const result = [];
  const queue = [''];
  for (let i = 0; i < queue.length && i < 500 && result.length < 30; i++) {
    const parent = queue[i];
    const entries = await fs.promises.readdir(path.join(workspace, parent), { withFileTypes: true }).catch(() => []);
    for (const item of entries) {
      if (skip.has(item.name) || item.isSymbolicLink() || /[\n\r]/.test(item.name)) continue;
      const relative = parent ? parent + '/' + item.name : item.name;
      if (item.isDirectory()) queue.push(relative);
      else if (item.isFile() && relative.toLowerCase().includes(needle)) result.push(relative);
      if (result.length >= 30) break;
    }
  }
  return result.sort();
}

module.exports = { openPlan, openIn, searchFiles, editorChoices };
