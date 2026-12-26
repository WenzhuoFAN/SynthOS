'use strict';

// Launch the desktop through npm start with a disposable profile on both OSes.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const project = path.resolve(__dirname, '..');
const cache = path.join(project, '.cache');
if (!process.env.npm_execpath) throw new Error('Run npm run test:ui from the desktop project.');
fs.mkdirSync(cache, { recursive: true });
const profile = fs.mkdtempSync(path.join(cache, 'profile-'));
const tmp = path.join(profile, 'tmp');
fs.mkdirSync(tmp);
function launch(stage) {
  const result = spawnSync(process.execPath, [process.env.npm_execpath, 'start'], {
    cwd: project, stdio: 'inherit', env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
      SYNTHOS_SMOKE_HISTORY: stage || '', SYNTHOS_SMOKE_WEB: process.argv.includes('--web-history') ? '1' : '',
      SYNTHOS_UI_HASH: '', SYNTHOS_UI_SMOKE: '1', SYNTHOS_SMOKE_SUITE: '1', SYNTHOS_UI_SMOKE_DIR: profile }
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
try {
  if (process.argv.includes('--history')) {
    for (const stage of ['import', 'restart', 'deleted']) {
      launch(stage);
      if (process.exitCode) break;
    }
  } else launch();
} finally {
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
}
