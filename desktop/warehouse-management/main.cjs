const { app, BrowserWindow, dialog, ipcMain, Menu, session, shell } = require("electron");
const path = require("node:path");
const { startLocalRuntime } = require("./local-runtime.cjs");

let mainWindow;
let setupWindow;
let runtime;
let launching = false;
let quitting = false;
let restoring = false;
let restoreActionPending = false;
let activeOrigin;
let preview;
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
          preload: path.join(__dirname, "preload.cjs"),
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
        if (!quitting && !restoring) {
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
      activeOrigin = result.origin;
      const openedWindow = mainWindow;
      mainWindow.on("closed", () => { if (mainWindow === openedWindow) mainWindow = null; });
      setupWindow?.close();
    } catch (error) {
      runtime?.stop().catch(() => {});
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

  async function requireLocalAdmin(event) {
    if (restoring || !runtime || !mainWindow ||
        event.sender !== mainWindow.webContents ||
        event.senderFrame !== mainWindow.webContents.mainFrame ||
        !event.sender.getURL().startsWith(activeOrigin + "/")) {
      throw new Error("غير مصرح.");
    }
    const response = await session.fromPartition(localSession).fetch(activeOrigin + "/api/auth/me", {
      credentials: "include", cache: "no-store",
    });
    if (!response.ok || (await response.json()).role_name !== "admin") {
      throw new Error("الاستعادة متاحة لمدير النظام بعد تسجيل الدخول فقط.");
    }
  }

  async function maintenance(payload) {
    const worker = startLocalRuntime({ resources, dataDirectory, maintenance: payload });
    try {
      const event = await worker.ready;
      await worker.exited;
      return event.result;
    } finally {
      worker.child.stdin.end();
      await worker.exited;
    }
  }

  async function serializeRestore(action) {
    if (restoreActionPending) throw new Error("توجد عملية استعادة أو معاينة قيد التنفيذ.");
    restoreActionPending = true;
    try {
      return await action();
    } finally { restoreActionPending = false; }
  }

  ipcMain.handle("local:preview-restore", (event) => serializeRestore(async () => {
    await requireLocalAdmin(event);
    preview = null;
    const selection = await dialog.showOpenDialog(mainWindow, {
      title: "اختر نسخة SQLite محلية لفحصها",
      defaultPath: path.join(dataDirectory, "backups"),
      properties: ["openFile"],
      filters: [{ name: "نسخة SQLite", extensions: ["sqlite3", "sqlite", "db"] }],
    });
    if (selection.canceled) return null;
    await requireLocalAdmin(event);
    preview = await maintenance({ operation: "preview_restore", source: selection.filePaths[0] });
    const { token, sha256, ...publicPreview } = preview;
    return publicPreview;
  }));

  ipcMain.handle("local:restore", (event, confirmation) => serializeRestore(async () => {
    await requireLocalAdmin(event);
    if (!preview || confirmation !== "استبدال بيانات الجهاز") {
      throw new Error("عاين النسخة واكتب عبارة التأكيد أولًا.");
    }
    const accepted = await dialog.showMessageBox(mainWindow, {
      type: "warning", title: "تأكيد استبدال بيانات هذا الجهاز",
      message: `استعادة ${preview.filename}؟`,
      detail: "ستُستبدل بيانات الجهاز بالنسخة التي عاينتها. تُحفظ نسخة أمان قبل الاستبدال. ستحتاج إلى كلمة مرور مدير موجود في النسخة المستعادة. لا تتغير بيانات Replit.",
      buttons: ["إلغاء", "استعادة واستبدال"], defaultId: 0, cancelId: 0, noLink: true,
    });
    if (accepted.response !== 1) return { cancelled: true };
    await requireLocalAdmin(event);
    restoring = true;
    const selected = preview;
    preview = null;
    // Hide the renderer while its backend is unavailable; never accept writes.
    mainWindow.hide();
    let result;
    let failure;
    try {
      await runtime.stop();
      runtime = null;
      result = await maintenance({
        operation: "restore", restore_token: selected.token, sha256: selected.sha256,
      });
    } catch (error) {
      failure = error;
      if (runtime) await runtime.exited;
      runtime = null;
    }
    // Recreate the origin and clear all old session cookies on either outcome.
    const previousWindow = mainWindow;
    try {
      await launch();
      previousWindow.destroy();
      if (failure) dialog.showErrorBox("لم تكتمل الاستعادة", failure.message);
      else await dialog.showMessageBox(mainWindow, {
        type: "info", message: "تمت استعادة النسخة. سجّل الدخول بحساب من النسخة المستعادة.",
        detail: `نسخة بيانات الجهاز قبل الاستعادة:\n${result.safety_backup}`,
      });
    } catch (error) {
      dialog.showErrorBox("تعذر إعادة التشغيل", "أعد فتح البرنامج. لا تحذف قاعدة البيانات أو نسخ الأمان.");
      restoring = false;
      app.quit();
    } finally { restoring = false; }
    return { restored: !failure };
  }));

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
  app.on("before-quit", (event) => {
    if (restoring) { event.preventDefault(); return; }
    quitting = true;
    runtime?.stop().catch(() => {});
  });
  app.on("window-all-closed", () => { if (!restoring) app.quit(); });
}
