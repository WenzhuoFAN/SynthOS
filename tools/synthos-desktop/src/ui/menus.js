'use strict';

function openMenu({ platform, editors = [] }) {
  const editor = (id, name) => ({ id, label: '在 ' + name + ' 中打开', icon: 'open',
    disabled: !editors.some(item => item.id === id) });
  return [
    editor('vscode', 'VS Code'), editor('cursor', 'Cursor'), null,
    { id: 'folder', label: platform === 'darwin' ? '在访达中显示' : '在资源管理器中显示', icon: 'folder' },
    { id: 'terminal', label: '在终端中打开', icon: 'terminal' }
  ];
}

function projectMenu({ path, missing, git, running }, info) {
  const options = [
    { id: 'new', label: '在此项目新建对话', icon: 'plus' },
    { id: 'worktree', label: '新建 Worktree 对话', icon: 'branch', disabled: !path || !git },
    null, ...openMenu(info)
  ].map(item => item && ({ ...item, disabled: !!(missing || item.disabled) }));
  if (path) options.push(null, { id: 'remove', label: '从项目列表移除', icon: 'trash', danger: true, disabled: !!running });
  return options;
}

function threadMenu({ pinned, archived, running }) {
  return [
    { id: 'open-tab', label: '在新标签页打开', icon: 'open', disabled: !!archived },
    { id: pinned ? 'unpin' : 'pin', label: pinned ? '取消置顶' : '置顶', icon: 'pin' },
    { id: 'rename', label: '重命名', icon: 'pencil' }, null,
    { id: 'copy-id', label: '复制线程 ID', icon: 'copy' },
    { id: 'copy-summary', label: '复制摘要', icon: 'file' }, null,
    { id: archived ? 'restore' : 'archive', label: archived ? '取消归档' : '归档', icon: 'archive', disabled: !!running },
    { id: 'delete', label: '删除线程', icon: 'trash', danger: true }
  ];
}

if (typeof module !== 'undefined') module.exports = { projectMenu, threadMenu, openMenu };
