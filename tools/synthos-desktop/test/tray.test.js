'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { attachTray, showWindow } = require('../src/main/tray');

function setup(platform, opts = {}) {
  let quitting = false;
  const events = [];
  const win = Object.assign(new EventEmitter(), {
    visible: true, minimized: false, isDestroyed: () => false,
    isMinimized() { return this.minimized; },
    restore() { this.minimized = false; events.push('restore'); },
    show() { this.visible = true; events.push('show'); },
    hide() { this.visible = false; events.push('hide'); },
    focus() { events.push('focus'); }
  });
  class Tray extends EventEmitter {
    constructor(icon) { super(); events.push(icon); }
    setContextMenu(menu) { if (opts.fail) throw new Error('tray unavailable'); this.menu = menu; }
    setToolTip(title) { assert.equal(title, 'SynthOS'); }
    isDestroyed() { return !!this.dead; }
    destroy() { this.dead = true; events.push('destroy'); }
  }
  const attached = attachTray({ platform, win, icon: opts.missing ? undefined : 'icon.ico', Tray,
    Menu: { buildFromTemplate: items => items }, isQuitting: () => quitting,
    quit: () => { quitting = true; events.push('quit'); } });
  function close() {
    let prevented = false;
    win.emit('close', { preventDefault() { prevented = true; } });
    return prevented;
  }
  return { win, events, attached, close, shutdown: () => { quitting = true; } };
}

test('Windows close hides the same window, clicks and menu restore it and explicit exit can close', () => {
  const { win, events, attached: { tray, menu }, close } = setup('win32');
  assert.equal(close(), true);
  assert.equal(win.visible, false);
  for (const type of ['click', 'double-click', 'balloon-click']) {
    win.minimized = true;
    tray.emit(type);
    assert.deepEqual(events.slice(-3), ['restore', 'show', 'focus']);
    assert.ok(win.visible);
    assert.equal(close(), true);
  }
  menu.find(item => item.id === 'tray-show').click();
  assert.ok(win.visible);
  assert.equal(close(), true);
  menu.find(item => item.id === 'tray-quit').click();
  assert.equal(close(), false);
  win.emit('closed');
  assert.deepEqual(events.slice(-2), ['quit', 'destroy']);
  assert.equal(events.filter(e => e === 'icon.ico').length, 1);
});

test('never intercept installer quit, session end, missing icon or failed Windows tray', () => {
  for (const action of ['shutdown', 'session-end', 'destroy']) {
    const { shutdown, win, attached, close } = setup('win32');
    if (action === 'shutdown') shutdown();
    else if (action === 'destroy') attached.tray.destroy();
    else win.emit('session-end');
    assert.equal(close(), false);
    win.emit('closed');
    assert.equal(attached.tray.isDestroyed(), true);
  }
  for (const opts of [{ missing: true }, { fail: true }]) {
    const { attached, close, events } = setup('win32', opts);
    assert.ok(!attached);
    assert.equal(close(), false);
    if (opts.fail) assert.equal(events.at(-1), 'destroy');
  }
});

for (const platform of ['darwin', 'linux']) test(platform + ' does not create a tray or intercept closing', () => {
  const { attached, close, events, win } = setup(platform);
  assert.ok(!attached);
  assert.equal(close(), false);
  assert.deepEqual(events, []);
  showWindow(win);
  assert.deepEqual(events, ['show', 'focus']);
});
