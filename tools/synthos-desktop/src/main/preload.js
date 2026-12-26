'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const methods = [
  'authState', 'login', 'logout', 'getStatus', 'getWorkState',
  'getResearch', 'addPapers', 'clearPapers', 'extractPapers', 'searchLiterature', 'openLiterature',
  'exportResearch', 'revealResearch', 'cancelResearch', 'getPaperPage', 'revealPaper', 'openMessageLink',
  'pickWorkspace', 'useDefaultWorkspace', 'pickFiles', 'importFiles', 'revealFile',
  'setModel', 'setPermissionMode', 'send', 'interrupt', 'newThread', 'approve', 'undo', 'openWorkspace', 'openWebsite',
  'getAppInfo', 'setTheme', 'getProjects', 'selectProject', 'removeProject', 'revealProject',
  'openDefaultWorkspaceRoot', 'selectThread', 'createThread', 'setEffort', 'compact',
  'scanLegacy', 'importLegacy', 'getWebHistory', 'openWebChat',
  'searchFiles', 'review', 'gitChange', 'repoInfo', 'openIn', 'threadAction', 'runTerminal', 'stopTerminal',
  'updateSettings', 'chooseFolder', 'openWorktreeRoot', 'listSkills', 'readSkill', 'createSkill',
  'toggleSkill', 'revealSkill', 'getAutomations', 'createAutomation', 'automationAction',
  'getUpdateState', 'checkForUpdates', 'downloadUpdate', 'cancelUpdate', 'installUpdate'
];
async function invoke(method, ...args) {
  const result = await ipcRenderer.invoke('synthos:' + method, ...args);
  if (!result.ok) throw result.error;
  return result.value;
}
const api = Object.fromEntries(methods.map(method => [method, (...args) => invoke(method, ...args)]));
api.platform = process.platform;
api.getPathForFile = file => {
  try {
    return (webUtils && typeof webUtils.getPathForFile === 'function' && file)
      ? (webUtils.getPathForFile(file) || '')
      : '';
  } catch {
    return '';
  }
};
// No raw path argument is exposed for this IPC. Only genuine OS File objects
// from the drop can be resolved by webUtils in the isolated preload.
api.dropPapers = async files => {
  if (!Array.isArray(files) || !files.length || files.length > 200) throw new Error('请拖入一批 PDF 或一个论文文件夹');
  const paths = Array.from(files, api.getPathForFile);
  if (paths.some(file => !file)) throw new Error('无法读取拖入的文件，请点击选择文件夹或添加 PDF');
  return invoke('dropPapers', paths);
};
api.onEvent = cb => {
  if (typeof cb !== 'function') throw new TypeError('Callback required');
  const listener = (_event, payload) => cb(payload);
  ipcRenderer.on('synthos:event', listener);
  return () => ipcRenderer.removeListener('synthos:event', listener);
};
contextBridge.exposeInMainWorld('synthos', api);

if (process.argv.includes('--synthos-ui-dev')) contextBridge.exposeInMainWorld('synthosDev', true);
