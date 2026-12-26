'use strict';

// Tabs belong to the window. Closing one never mutates the underlying thread.
function createThreadTabs() {
  let ids = [];
  function select(previous, next, keep = false) {
    if (!next || ids.includes(next)) return;
    const index = ids.indexOf(previous);
    if (keep || index === -1) ids.push(next);
    else ids[index] = next;
  }
  function list(threads) {
    const visible = new Map(threads.filter(row => !row.archived).map(row => [row.id, row]));
    ids = ids.filter(id => visible.has(id));
    return ids.map(id => visible.get(id));
  }
  function neighbor(id) {
    const index = ids.indexOf(id);
    return index < 0 ? undefined : ids[index + 1] ?? ids[index - 1];
  }
  return { select, list, neighbor,
    close: id => { ids = ids.filter(key => key !== id); },
    clear: () => { ids = []; } };
}

if (typeof module !== 'undefined') module.exports = { createThreadTabs };
