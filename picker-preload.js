const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('picker', {
  sources: () => ipcRenderer.invoke('picker:sources'),
  // Apps com som agora: [{ pid, key, name, icon }].
  apps: () => ipcRenderer.invoke('picker:apps'),
  // muted: pids dos apps tirados do som da tela inteira.
  choose: (id, withAudio, muted = []) => ipcRenderer.send('picker:choose', id, withAudio, muted),
});
