'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const inv = (ch) => (...args) => ipcRenderer.invoke(ch, ...args);
const on = (ch) => (fn) => {
  const h = (_e, payload) => fn(payload);
  ipcRenderer.on(ch, h);
  return () => ipcRenderer.removeListener(ch, h);
};

contextBridge.exposeInMainWorld('api', {
  settings: { get: inv('settings:get'), set: inv('settings:set'), reset: inv('settings:reset'), onChanged: on('settings:changed') },
  app: {
    info: inv('app:info'), openExternal: inv('app:openExternal'), openLogin: inv('app:openLogin'),
    onStatus: on('app:status'),
  },
  win: { setProtected: inv('window:setProtected'), focus: inv('window:focus'), flash: inv('window:flash') },
  dialog: { pickFolder: inv('dialog:pickFolder'), pickFiles: inv('dialog:pickFiles') },
  fs: { exists: inv('fs:exists'), readImageFile: inv('fs:readImageFile') },
  claude: {
    send: inv('claude:send'), interrupt: inv('claude:interrupt'), reset: inv('claude:reset'),
    resume: inv('claude:resume'), permission: inv('claude:permission'), state: inv('claude:state'),
    onEvent: on('claude:event'),
  },
  capture: {
    region: inv('capture:region'), full: inv('capture:full'), repeat: inv('capture:repeat'),
    listWindows: inv('capture:listWindows'), window: inv('capture:window'), stopRecord: inv('capture:stopRecord'),
    grabRegion: inv('capture:grabRegion'), liveBorder: inv('capture:liveBorder'),
    onImage: on('capture:image'), onVideo: on('capture:video'),
  },
  files: {
    saveImage: inv('files:saveImage'), openFolder: inv('files:openFolder'), showItem: inv('files:showItem'),
    openPath: inv('files:openPath'), captureDir: inv('files:captureDir'),
    pathFor: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } },
  },
  clipboard: { writeImage: inv('clipboard:writeImage'), writeText: inv('clipboard:writeText') },
  exporter: { save: inv('export:save') },
  history: { list: inv('history:list'), load: inv('history:load'), save: inv('history:save'), remove: inv('history:delete') },
});
