const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("warehouseDesktop", {
  initialize: (password) => ipcRenderer.invoke("local:initialize", password),
  previewRestore: () => ipcRenderer.invoke("local:preview-restore"),
  restore: (confirmation) => ipcRenderer.invoke("local:restore", confirmation),
});
