'use strict';

// 渲染进程只能通过这几个白名单方法跟主进程说话
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('touchpad', {
  snapshot: () => ipcRenderer.invoke('snapshot'),
  restart: () => ipcRenderer.invoke('restart'),
  copyPairUrl: () => ipcRenderer.invoke('copyPairUrl'),
  openFirewall: () => ipcRenderer.invoke('openFirewall'),
  openPage: () => ipcRenderer.invoke('openPage'),
  openLogs: () => ipcRenderer.invoke('openLogs'),
  // 设备管理：新设备确认与已配对设备的断开/移除
  approve: (id) => ipcRenderer.invoke('approve', id),
  reject: (id) => ipcRenderer.invoke('reject', id),
  disconnect: (id) => ipcRenderer.invoke('disconnect', id),
  remove: (id) => ipcRenderer.invoke('remove', id),
  onState: (handler) => {
    const listener = (_event, state) => handler(state);
    ipcRenderer.on('state', listener);
    return () => ipcRenderer.removeListener('state', listener);
  },
});
