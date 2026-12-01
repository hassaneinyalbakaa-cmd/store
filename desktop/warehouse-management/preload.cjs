const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("warehouseDesktop", {
  initialize: (password) => ipcRenderer.invoke("local:initialize", password),
});
