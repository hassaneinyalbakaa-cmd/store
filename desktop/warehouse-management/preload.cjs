const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("warehouseDesktop", {
  initialize: (password) => ipcRenderer.invoke("local:initialize", password),
  getNetworkState: () => ipcRenderer.invoke("local:network-state"),
  testConnection: (serverUrl) => ipcRenderer.invoke("local:test-connection", serverUrl),
  configureNetwork: (payload) => ipcRenderer.invoke("local:configure-network", payload),
  previewRestore: () => ipcRenderer.invoke("local:preview-restore"),
  restore: (confirmation) => ipcRenderer.invoke("local:restore", confirmation),
});
