'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');

// electron-builder can fall back to Electron's icon without failing the build.
// Verify the actual application before it is signed and packaged into DMG/ZIP.
module.exports = async function verifyMacIcon({ electronPlatformName, appOutDir, packager }) {
  if (electronPlatformName !== 'darwin') return;
  const contents = path.join(appOutDir, packager.appInfo.productFilename + '.app', 'Contents');
  const icon = execFileSync('/usr/bin/plutil', [
    '-extract', 'CFBundleIconFile', 'raw', '-o', '-', path.join(contents, 'Info.plist')
  ], { encoding: 'utf8' }).trim();
  const generated = await packager.getIconPath();
  if (icon !== 'icon.icns' || !generated) throw new Error('Unexpected SynthOS Mac icon: ' + icon);
  const actual = await fs.readFile(path.join(contents, 'Resources', icon));
  if (actual.toString('ascii', 0, 4) !== 'icns' || !actual.equals(await fs.readFile(generated))) {
    throw new Error('SynthOS Mac icon mismatch: ' + icon);
  }
  console.log('Verified SynthOS macOS bundle icon:', icon, actual.length, 'bytes');
};
