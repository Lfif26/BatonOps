'use strict'
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('projects', {
  list: () => ipcRenderer.invoke('projects:list'),
  pickFolder: () => ipcRenderer.invoke('projects:pick-folder'),
  preflight: id => ipcRenderer.invoke('projects:preflight', id),
  initEmpty: id => ipcRenderer.invoke('projects:init-empty', id),
  probe: () => ipcRenderer.invoke('projects:probe'),
  open: id => ipcRenderer.invoke('projects:open', id),
  switch: (id, roles) => ipcRenderer.invoke('projects:switch', id, roles),
  removeRecent: id => ipcRenderer.invoke('projects:remove-recent', id),
  restoreRecent: token => ipcRenderer.invoke('projects:restore-recent', token)
})
contextBridge.exposeInMainWorld('board', {
  call: (method, params) => ipcRenderer.invoke('board:call', method, params),
  openRun: id => ipcRenderer.invoke('board:open-run', id),
  copySession: id => ipcRenderer.invoke('board:copy-session', id),
  copyText: value => ipcRenderer.invoke('board:copy-text', value),
  openSupervisor: selector => ipcRenderer.invoke('board:open-supervisor', selector),
  newWindow: () => ipcRenderer.invoke('board:new-window')
})
