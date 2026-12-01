const { app, BrowserWindow, dialog, ipcMain, Menu, session, shell } = require("electron");
const path = require("node:path");
const { startLocalRuntime } = require("./local-runtime.cjs");

let mainWindow;
let setupWindow;
let runtime;
let launching = false;
let quitting = false;
const resources = app.isPackaged ? process.resourcesPath : path.join(__dirname, "resources");
const dataDirectory = path.join(app.getPath("userData"), "local-data");
const icon = path.join(__dirname, "build", "icon.ico");
const localSession = "warehouse-offline";

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    const window = mainWindow || setupWindow;
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });

  function showSetup() {
    setupWindow = new BrowserWindow({
      width: 600, height: 600, resizable: false, icon,
      title: "إعداد النسخة المحلية",
      webPreferences: {
        contextIsolation: true, nodeIntegration: false, sandbox: true,
        preload: path.join(__dirname, "preload.cjs"),
      },
    });
    setupWindow.setMenuBarVisibility(false);
    setupWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    setupWindow.webContents.on("will-navigate", (event) => event.preventDefault());
    setupWindow.loadFile(path.join(__dirname, "setup.html"));
    setupWindow.on("closed", () => { setupWindow = null; });
  }

  async function launch(password) {
    if (launching) throw new Error("جارٍ تشغيل البرنامج.");
    launching = true;
    try {
      runtime = startLocalRuntime({ resources, dataDirectory, password });
      const result = await runtime.ready;
      if (result.setupRequired) {
        runtime = null;
        if (!setupWindow) showSetup();
        return;
      }
      const local = session.fromPartition(localSession);
      await local.clearStorageData({ storages: ["cookies"] });
      await local.cookies.set({
        url: result.origin, name: "warehouse_local", value: result.token,
        httpOnly: true, secure: false, sameSite: "strict", path: "/",
      });
      // Network traffic is restricted to this launch's loopback origin.
      local.webRequest.onBeforeRequest((details, callback) => {
        callback({ cancel: !details.url.startsWith(result.origin + "/") });
      });
      local.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      mainWindow = new BrowserWindow({
        width: 1440, height: 920, minWidth: 1024, minHeight: 680, icon,
        title: "نظام إدارة المخزن — نسخة محلية",
        webPreferences: {
          partition: localSession, contextIsolation: true,
          nodeIntegration: false, sandbox: true,
        },
      });
      mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      mainWindow.webContents.on("will-navigate", (event, url) => {
        if (!url.startsWith(result.origin + "/")) event.preventDefault();
      });
      local.removeAllListeners("will-download");
      local.on("will-download", (_event, item) => {
        item.setSaveDialogOptions({
          defaultPath: path.join(app.getPath("downloads"), path.basename(item.getFilename())),
        });
      });
      const child = runtime.child;
      child.on("exit", () => {
        if (!quitting) {
          dialog.showErrorBox("توقفت الخدمة المحلية", "أغلق البرنامج وافتحه مجددًا. لا تحذف ملف قاعدة البيانات.");
          app.quit();
        }
      });
      // The child reports its socket before the ASGI startup finishes.
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          const response = await local.fetch(result.origin + "/api/healthz", { credentials: "include" });
          if (response.ok) break;
        } catch {}
        if (attempt === 99) throw new Error("لم تكتمل تهيئة الخدمة المحلية.");
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      await mainWindow.loadURL(result.origin + "/");
      mainWindow.on("closed", () => { mainWindow = null; });
      setupWindow?.close();
    } catch (error) {
      runtime?.stop();
      runtime = null;
      throw error;
    } finally { launching = false; }
  }

  ipcMain.handle("local:initialize", async (event, password) => {
    if (!setupWindow || event.sender !== setupWindow.webContents) throw new Error("غير مصرح");
    if (typeof password !== "string" || password.length < 12 || password.length > 256 || !password.trim()) {
      throw new Error("اختر كلمة مرور بين 12 و256 حرفًا.");
    }
    await launch(password);
    return true;
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(Menu.buildFromTemplate([{
      label: "النظام المحلي", submenu: [
        { label: "فتح مجلد البيانات", click: () => shell.openPath(dataDirectory) },
        { label: "إعادة تحميل", accelerator: "CmdOrCtrl+R", click: () => mainWindow?.reload() },
        { label: "إغلاق", role: "quit" },
      ],
    }]));
    try { await launch(); }
    catch (error) { dialog.showErrorBox("تعذر التشغيل", error.message); app.quit(); }
  });
  app.on("before-quit", () => { quitting = true; runtime?.stop(); });
  app.on("window-all-closed", () => app.quit());
}
