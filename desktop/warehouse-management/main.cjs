const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, session, shell } = require("electron");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const { URL } = require("node:url");
const { startLocalRuntime } = require("./local-runtime.cjs");
const {
  DEFAULT_LAN_PORT,
  getLanAddresses,
  loadNetworkConfig,
  normalizeServerUrl,
  saveNetworkConfig,
  validateNetworkConfig,
} = require(path.join(__dirname, "network-config.cjs"));

let mainWindow;
let setupWindow;
let runtime;
let launching = false;
let quitting = false;
let restoring = false;
let switchingMode = false;
let restoreActionPending = false;
let activeOrigin;
let activeConfig = { mode: "standalone" };
let setupSettingsMode = false;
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

  function isDatabaseInitialized() {
    const dbFile = path.join(dataDirectory, "warehouse.sqlite3");
    try {
      return fs.existsSync(dbFile) && fs.statSync(dbFile).size > 0;
    } catch {
      return false;
    }
  }

  function probeDirectHttpHealth(origin, timeoutMs = 5000) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      try {
        const target = new URL("/api/healthz", origin);
        const transport = target.protocol === "https:" ? https : http;
        const req = transport.get(
          target,
          { headers: { Accept: "application/json", "Cache-Control": "no-store" }, timeout: timeoutMs },
          (res) => {
            res.resume();
            done({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode });
          },
        );
        req.on("timeout", () => {
          req.destroy();
          done({ ok: false, reason: "timeout" });
        });
        req.on("error", (err) => {
          done({ ok: false, reason: err?.code || "network_error" });
        });
      } catch {
        done({ ok: false, reason: "invalid_url" });
      }
    });
  }

  function formatProbeError(origin, probe) {
    if (probe.reason === "ECONNREFUSED") {
      return `تم رفض الاتصال على ${origin}. تأكد من تشغيل البرنامج على الجهاز الرئيسي بوضع «جهاز رئيسي (خادم للشبكة المحلية)» على نفس المنفذ.`;
    }
    if (probe.reason === "timeout" || probe.reason === "ETIMEDOUT") {
      return `انتهت مهلة الاتصال بـ ${origin}. تأكد أن الجهازين على نفس الشبكة المحلية وأن جدار حماية Windows يسمح بالمنفذ.`;
    }
    if (probe.reason === "ENOTFOUND" || probe.reason === "EAI_AGAIN") {
      return `تعذر العثور على العنوان ${origin}. تحقق من صحة عنوان IP المكتوب.`;
    }
    return `تعذر الاتصال بالجهاز الرئيسي (${origin}). تأكد من تشغيل الجهاز الرئيسي وفتح المنفذ في جدار الحماية.`;
  }

  async function probeServerHealth(origin, targetSession) {
    const fetcher = targetSession ? targetSession.fetch.bind(targetSession) : fetch;
    const useAbort = typeof AbortController === "function" && typeof clearTimeout === "function";
    const controller = useAbort ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
    try {
      const options = { credentials: "include", cache: "no-store" };
      if (controller) options.signal = controller.signal;
      const response = await fetcher(origin + "/api/healthz", options);
      return response.ok;
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function showSetup({ isSettingsMode = false } = {}) {
    setupSettingsMode = isSettingsMode;
    if (setupWindow) {
      setupWindow.focus();
      return;
    }
    setupWindow = new BrowserWindow({
      width: 640, height: 700, resizable: false, icon,
      title: isSettingsMode ? "إعدادات الشبكة والربط (IP)" : "إعداد النسخة المحلية",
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

  async function openMainWindow({ origin, title, localToken = null }) {
    const local = session.fromPartition(localSession);
    await local.clearStorageData({ storages: ["cookies"] });
    if (localToken) {
      await local.cookies.set({
        url: origin, name: "warehouse_local", value: localToken,
        httpOnly: true, secure: false, sameSite: "strict", path: "/",
      });
    }
    // Network traffic is strictly restricted to the configured local/LAN origin.
    local.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !details.url.startsWith(origin + "/") });
    });
    local.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    const nextWindow = new BrowserWindow({
      width: 1440, height: 920, minWidth: 1024, minHeight: 680, icon,
      title,
      webPreferences: {
        partition: localSession, contextIsolation: true,
        nodeIntegration: false, sandbox: true,
        preload: path.join(__dirname, "preload.cjs"),
      },
    });
    nextWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    nextWindow.webContents.on("will-navigate", (event, url) => {
      if (!url.startsWith(origin + "/")) event.preventDefault();
    });
    local.removeAllListeners("will-download");
    local.on("will-download", (_event, item) => {
      item.setSaveDialogOptions({
        defaultPath: path.join(app.getPath("downloads"), path.basename(item.getFilename())),
      });
    });

    for (let attempt = 0; attempt < 100; attempt++) {
      if (await probeServerHealth(origin, local)) break;
      if (attempt === 99) {
        nextWindow.destroy();
        throw new Error("لم تكتمل تهيئة الاتصال بالخادم.");
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }

    await nextWindow.loadURL(origin + "/");
    activeOrigin = origin;
    mainWindow = nextWindow;
    nextWindow.on("closed", () => { if (mainWindow === nextWindow) mainWindow = null; });
    setupWindow?.close();
  }

  async function launch(password, configOverride = null) {
    if (launching) throw new Error("جارٍ تشغيل البرنامج.");
    launching = true;
    try {
      const config = configOverride
        ? validateNetworkConfig(configOverride)
        : loadNetworkConfig(dataDirectory);
      activeConfig = config;

      if (config.mode === "lan_client") {
        const probe = await probeDirectHttpHealth(config.serverUrl);
        if (!probe.ok) {
          throw new Error(formatProbeError(config.serverUrl, probe));
        }
        const host = new URL(config.serverUrl).host;
        await openMainWindow({
          origin: config.serverUrl,
          title: `نظام إدارة المخزن — جهاز فرعي (${host})`,
          localToken: null,
        });
        return;
      }

      const isLanServer = config.mode === "lan_server";
      runtime = startLocalRuntime({
        resources,
        dataDirectory,
        password,
        networkMode: isLanServer ? "lan_server" : "standalone",
        lanPort: isLanServer ? config.port : DEFAULT_LAN_PORT,
      });
      const result = await runtime.ready;
      if (result.setupRequired) {
        runtime = null;
        if (!setupWindow) showSetup({ isSettingsMode: false });
        return;
      }
      const child = runtime.child;
      child.on("exit", () => {
        if (!quitting && !restoring && !switchingMode) {
          dialog.showErrorBox("توقفت الخدمة المحلية", "أغلق البرنامج وافتحه مجددًا. لا تحذف ملف قاعدة البيانات.");
          app.quit();
        }
      });
      const port = result.port || Number(new URL(result.origin).port);
      await openMainWindow({
        origin: result.origin,
        title: isLanServer
          ? `نظام إدارة المخزن — خادم الشبكة المحلية (منفذ ${port})`
          : "نظام إدارة المخزن — نسخة محلية",
        localToken: isLanServer ? null : result.token,
      });
    } catch (error) {
      runtime?.stop().catch(() => {});
      runtime = null;
      throw error;
    } finally { launching = false; }
  }

  async function showLanInfoDialog() {
    const config = activeConfig || loadNetworkConfig(dataDirectory);
    if (config.mode === "lan_server") {
      const port = config.port || DEFAULT_LAN_PORT;
      const addresses = getLanAddresses();
      const urls = addresses.length > 0
        ? addresses.map((entry) => `http://${entry.address}:${port}`)
        : [`http://<IP-هذا-الجهاز>:${port}`];
      const primaryUrl = urls[0];
      const choice = await dialog.showMessageBox(mainWindow || setupWindow, {
        type: "info",
        title: "عنوان الشبكة المحلية (IP)",
        message: "هذا الحاسوب يعمل كجهاز رئيسي (خادم للشبكة المحلية)",
        detail:
          `استخدم أحد العناوين التالية على الأجهزة الفرعية أو في المتصفح داخل نفس الشبكة:\n\n` +
          `${urls.join("\n")}\n\n` +
          `ملاحظة: تأكد من السماح للمنفذ ${port} في جدار حماية Windows (الشبكة الخاصة).`,
        buttons: ["نسخ العنوان", "إغلاق"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (choice.response === 0 && clipboard) {
        clipboard.writeText(primaryUrl);
      }
      return;
    }
    if (config.mode === "lan_client") {
      await dialog.showMessageBox(mainWindow || setupWindow, {
        type: "info",
        title: "حالة الاتصال بالشبكة المحلية",
        message: "هذا الحاسوب يعمل كجهاز فرعي",
        detail: `متصل بالجهاز الرئيسي على العنوان:\n${config.serverUrl}`,
        buttons: ["حسناً"],
        noLink: true,
      });
      return;
    }
    await dialog.showMessageBox(mainWindow || setupWindow, {
      type: "info",
      title: "وضع التشغيل الحالي",
      message: "هذا الحاسوب يعمل بوضع جهاز منفرد (محلي فقط)",
      detail: "لمشاركة النظام مع أجهزة أخرى عبر الشبكة المحلية، افتح «النظام المحلي ← إعدادات الشبكة والربط (IP)» واختر وضع «جهاز رئيسي».",
      buttons: ["حسناً"],
      noLink: true,
    });
  }

  ipcMain.handle("local:initialize", async (event, password) => {
    if (!setupWindow || event.sender !== setupWindow.webContents) throw new Error("غير مصرح");
    if (typeof password !== "string" || password.length < 12 || password.length > 256 || !password.trim()) {
      throw new Error("اختر كلمة مرور بين 12 و256 حرفًا.");
    }
    await launch(password);
    return true;
  });

  ipcMain.handle("local:network-state", async (event) => {
    if (!setupWindow || event.sender !== setupWindow.webContents) throw new Error("غير مصرح");
    return {
      initialized: isDatabaseInitialized(),
      isSettingsMode: setupSettingsMode,
      config: loadNetworkConfig(dataDirectory),
      lanAddresses: getLanAddresses(),
    };
  });

  ipcMain.handle("local:test-connection", async (event, serverUrl) => {
    if (!setupWindow || event.sender !== setupWindow.webContents) throw new Error("غير مصرح");
    const normalized = normalizeServerUrl(serverUrl);
    const probe = await probeDirectHttpHealth(normalized);
    if (!probe.ok) {
      throw new Error(formatProbeError(normalized, probe));
    }
    return { ok: true, serverUrl: normalized };
  });

  ipcMain.handle("local:configure-network", async (event, payload) => {
    if (!setupWindow || event.sender !== setupWindow.webContents) throw new Error("غير مصرح");
    const normalized = validateNetworkConfig(payload);
    const password = payload?.password;
    const needsPassword = !isDatabaseInitialized() && normalized.mode !== "lan_client";
    if (needsPassword) {
      if (typeof password !== "string" || password.length < 12 || password.length > 256 || !password.trim()) {
        throw new Error("اختر كلمة مرور بين 12 و256 حرفًا.");
      }
    }
    if (normalized.mode === "lan_client") {
      const probe = await probeDirectHttpHealth(normalized.serverUrl);
      if (!probe.ok) {
        throw new Error(formatProbeError(normalized.serverUrl, probe));
      }
    }

    const previousConfig = loadNetworkConfig(dataDirectory);
    const previousWindow = mainWindow;
    switchingMode = true;
    try {
      if (runtime) {
        await runtime.stop().catch(() => {});
        runtime = null;
      }
      saveNetworkConfig(dataDirectory, normalized);
      await launch(needsPassword ? password : undefined, normalized);
      if (previousWindow && previousWindow !== mainWindow) {
        previousWindow.destroy();
      }
    } catch (error) {
      saveNetworkConfig(dataDirectory, previousConfig);
      throw error;
    } finally {
      switchingMode = false;
    }
    return true;
  });

  async function requireLocalAdmin(event) {
    if (activeConfig?.mode === "lan_client") {
      throw new Error("استعادة النسخ الاحتياطية متاحة من الجهاز الرئيسي (الخادم) فقط.");
    }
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
        { label: "إعدادات الشبكة والربط (IP)", click: () => showSetup({ isSettingsMode: true }) },
        { label: "عرض عنوان الشبكة المحلية (IP)", click: () => showLanInfoDialog() },
        { type: "separator" },
        { label: "فتح مجلد البيانات", click: () => shell.openPath(dataDirectory) },
        { label: "إعادة تحميل", accelerator: "CmdOrCtrl+R", click: () => mainWindow?.reload() },
        { label: "إغلاق", role: "quit" },
      ],
    }]));
    try {
      await launch();
    } catch (error) {
      const config = loadNetworkConfig(dataDirectory);
      if (config.mode === "lan_client" || config.mode === "lan_server") {
        dialog.showErrorBox("تعذر الاتصال أو التشغيل", error.message);
        showSetup({ isSettingsMode: true });
      } else {
        dialog.showErrorBox("تعذر التشغيل", error.message);
        app.quit();
      }
    }
  });
  app.on("before-quit", (event) => {
    if (restoring) { event.preventDefault(); return; }
    quitting = true;
    runtime?.stop().catch(() => {});
  });
  app.on("window-all-closed", () => { if (!restoring && !switchingMode) app.quit(); });
}
