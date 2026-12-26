'use strict';

function showWindow(win) {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function attachTray({ platform, win, icon, Tray, Menu, quit, isQuitting }) {
  if (platform !== 'win32' || !icon) return null;
  let tray;
  const destroy = () => { if (tray && !tray.isDestroyed()) tray.destroy(); };
  const show = () => { if (!isQuitting()) showWindow(win); };
  try {
    tray = new Tray(icon);
    const menu = Menu.buildFromTemplate([
      { id: 'tray-show', label: '显示 SynthOS', click: show },
      { type: 'separator' },
      { id: 'tray-quit', label: '退出 SynthOS', click: quit }
    ]);
    tray.setToolTip('SynthOS');
    tray.setContextMenu(menu);
    for (const name of ['click', 'double-click', 'balloon-click']) tray.on(name, show);
    win.once('session-end', destroy);
    win.once('closed', destroy);
    win.on('close', event => {
      // A missing tray must never strand the user in an invisible process.
      if (isQuitting() || tray.isDestroyed() || win.isDestroyed()) return;
      event.preventDefault();
      win.hide();
    });
    return { tray, menu };
  } catch {
    destroy();
    return null;
  }
}

module.exports = { attachTray, showWindow };
