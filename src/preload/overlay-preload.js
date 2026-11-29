'use strict';
// 範囲選択オーバーレイ・録画バー・カウントダウン用
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('overlayApi', {
  onInit: (fn) => ipcRenderer.on('overlay:init', (_e, p) => fn(p)),
  done: (payload) => ipcRenderer.send('overlay:done', payload),
  onCountdown: (fn) => ipcRenderer.on('countdown', (_e, n) => fn(n)),
  recorder: {
    onInit: (fn) => ipcRenderer.on('recorder:init', (_e, p) => fn(p)),
    onCommand: (fn) => ipcRenderer.on('recorder:command', (_e, cmd) => fn(cmd)),
    state: (st) => ipcRenderer.send('recorder:state', st),
    finished: (payload) => ipcRenderer.send('recorder:finished', payload),
    error: (msg) => ipcRenderer.send('recorder:error', String(msg)),
  },
});
