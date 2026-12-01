const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cheatmeetDesktop', Object.freeze({
  platform: process.platform,
  systemAudio: process.platform === 'darwin' || process.platform === 'win32',
  signIn: () => ipcRenderer.invoke('cheatmeet:desktop-sign-in'),
  cancelSignIn: () => ipcRenderer.invoke('cheatmeet:desktop-cancel-sign-in'),
  openSettings: () => ipcRenderer.invoke('cheatmeet:desktop-open-settings'),
}));
