'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const source = path.join(root, 'build', 'icon-mac.png');

test('macOS uses the Retina SynthOS icon and keeps the Windows ICO separate', () => {
  const config = fs.readFileSync(path.join(root, 'electron-builder.yml'), 'utf8');
  const block = name => config.split(new RegExp('^' + name + ':\\s*$', 'm'))[1].split(/^\S/m)[0];
  assert.match(block('mac'), /^  icon: build\/icon-mac\.png\s*$/m);
  assert.match(block('win'), /^  icon: build\/icon\.ico\s*$/m);
  assert.match(config, /^afterPack: scripts\/verify-mac-icon\.cjs\s*$/m);
  const png = fs.readFileSync(source);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20), png[25]], [1024, 1024, 6]);
});

test('Windows packaging needs no macOS tools', async () => {
  const verify = require('../scripts/verify-mac-icon.cjs');
  await verify({ electronPlatformName: 'win32' });
});

if (process.platform === 'darwin') {
  test('macOS packaging rejects a default icon, a missing resource and a substituted ICNS', async t => {
    const verify = require('../scripts/verify-mac-icon.cjs');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'synthos-mac-icon-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const contents = path.join(tmp, 'SynthOS.app', 'Contents');
    const plist = path.join(contents, 'Info.plist');
    const resource = path.join(contents, 'Resources', 'icon.icns');
    const expected = path.join(tmp, 'icon.icns');
    const set = path.join(tmp, 'icon.iconset');
    fs.mkdirSync(path.dirname(resource), { recursive: true });
    fs.mkdirSync(set);
    fs.copyFileSync(source, path.join(set, 'icon_512x512@2x.png'));
    execFileSync('iconutil', ['-c', 'icns', set, '-o', expected]);
    execFileSync('plutil', ['-create', 'xml1', plist]);
    execFileSync('plutil', ['-insert', 'CFBundleIconFile', '-string', 'electron.icns', plist]);
    const run = () => verify({ electronPlatformName: 'darwin', appOutDir: tmp,
      packager: { appInfo: { productFilename: 'SynthOS' }, getIconPath: async () => expected } });
    await assert.rejects(run, /electron\.icns/);
    execFileSync('plutil', ['-replace', 'CFBundleIconFile', '-string', 'icon.icns', plist]);
    await assert.rejects(run, { code: 'ENOENT' });
    fs.writeFileSync(resource, 'wrong icon');
    await assert.rejects(run, /mismatch/);
    fs.copyFileSync(expected, resource);
    await run();
  });
}
