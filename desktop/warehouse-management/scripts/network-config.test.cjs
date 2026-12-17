const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const {
  DEFAULT_LAN_PORT,
  getLanAddresses,
  loadNetworkConfig,
  normalizeServerUrl,
  saveNetworkConfig,
  validateLanPort,
} = require("../network-config.cjs");

test("normalizeServerUrl handles bare IP, IP:port, and full URL", () => {
  assert.equal(normalizeServerUrl("192.168.1.50"), `http://192.168.1.50:${DEFAULT_LAN_PORT}`);
  assert.equal(normalizeServerUrl("192.168.1.50:9090"), "http://192.168.1.50:9090");
  assert.equal(normalizeServerUrl("http://10.0.0.12:8080/dashboard"), "http://10.0.0.12:8080");
  assert.throws(() => normalizeServerUrl(""), /أدخل عنوان IP/);
  assert.throws(() => normalizeServerUrl("javascript:alert(1)"), /http أو https/);
  assert.throws(() => normalizeServerUrl("http://user:pass@192.168.1.50:8080"), /اسم مستخدم/);
});

test("validateLanPort enforces safe unprivileged port bounds", () => {
  assert.equal(validateLanPort(8080), 8080);
  assert.equal(validateLanPort("9000"), 9000);
  assert.throws(() => validateLanPort(80), /1024/);
  assert.throws(() => validateLanPort(70000), /65535/);
  assert.throws(() => validateLanPort("abc"), /غير صالح/);
});

test("loadNetworkConfig defaults to standalone and persists saved configs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "warehouse-net-"));
  try {
    assert.deepEqual(loadNetworkConfig(dir), { mode: "standalone" });
    saveNetworkConfig(dir, { mode: "lan_server", port: 8181 });
    assert.deepEqual(loadNetworkConfig(dir), { mode: "lan_server", port: 8181 });
    saveNetworkConfig(dir, { mode: "lan_client", serverUrl: "192.168.1.25:8181" });
    assert.deepEqual(loadNetworkConfig(dir), {
      mode: "lan_client",
      serverUrl: "http://192.168.1.25:8181",
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("getLanAddresses prioritizes private LAN IPv4 addresses and skips loopback/link-local", () => {
  const addresses = getLanAddresses({
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    eth0: [
      { address: "169.254.10.2", family: "IPv4", internal: false },
      { address: "203.0.113.5", family: "IPv4", internal: false },
      { address: "fe80::1", family: "IPv6", internal: false },
    ],
    wlan0: [{ address: "192.168.1.50", family: "IPv4", internal: false }],
  });
  assert.deepEqual(addresses, [
    { interfaceName: "wlan0", address: "192.168.1.50" },
    { interfaceName: "eth0", address: "203.0.113.5" },
  ]);
});

test("main.cjs test-connection and switching from standalone to lan_client are not blocked by old onBeforeRequest", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/api/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"status":"ok"}');
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html>ok</html>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const lanPort = server.address().port;
  const lanOrigin = `http://127.0.0.1:${lanPort}`;
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "warehouse-main-"));

  try {
    const handlers = new Map();
    const windows = [];
    let beforeRequestFilter = null;
    let menuTemplate = null;
    let ready;

    class Window extends EventEmitter {
      constructor() {
        super();
        this.webContents = new EventEmitter();
        this.webContents.mainFrame = {};
        this.webContents.setWindowOpenHandler = () => {};
        this.webContents.getURL = () => this.url;
        windows.push(this);
      }
      setMenuBarVisibility() {}
      async loadURL(url) { this.url = url; }
      loadFile(file) { this.file = file; }
      focus() {}
      close() { this.emit("closed"); }
      destroy() { this.emit("closed"); }
    }

    const local = new EventEmitter();
    Object.assign(local, {
      clearStorageData: async () => {},
      cookies: { set: async () => {} },
      webRequest: { onBeforeRequest: (fn) => { beforeRequestFilter = fn; } },
      setPermissionRequestHandler: () => {},
      fetch: async (url) => {
        if (beforeRequestFilter) {
          let cancelled = false;
          beforeRequestFilter({ url }, (res) => { cancelled = Boolean(res?.cancel); });
          if (cancelled) throw new Error("ERR_BLOCKED_BY_CLIENT");
        }
        return { ok: true, json: async () => ({ status: "ok" }) };
      },
    });

    const app = new EventEmitter();
    Object.assign(app, {
      isPackaged: false,
      getPath: () => userData,
      requestSingleInstanceLock: () => true,
      whenReady: () => ({ then: (cb) => { ready = cb; } }),
      quit: () => {},
    });

    const electron = {
      app,
      BrowserWindow: Window,
      ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
      Menu: { setApplicationMenu: () => {}, buildFromTemplate: (t) => { menuTemplate = t; return t; } },
      shell: { openPath: () => {} },
      session: { fromPartition: () => local },
      dialog: { showMessageBox: async () => ({ response: 0 }), showErrorBox: () => {} },
    };

    const runtime = {
      startLocalRuntime: () => {
        const child = new EventEmitter();
        child.stdin = { end() {} };
        return {
          child,
          exited: Promise.resolve({ code: 0 }),
          ready: Promise.resolve({ origin: "http://127.0.0.1:12345", port: 12345, token: "capability" }),
          stop: async () => { child.emit("exit", 0); },
        };
      },
    };

    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../main.cjs"), "utf8"), {
      require: (name) => name === "electron" ? electron : name === "./local-runtime.cjs" ? runtime : require(name),
      __dirname: path.resolve(__dirname, ".."),
      process,
      setTimeout,
      clearTimeout,
    });

    await ready();
    // Simulate opening "إعدادات الشبكة والربط (IP)" from the application menu.
    const settingsItem = menuTemplate[0].submenu.find((item) => item.label.includes("إعدادات الشبكة"));
    settingsItem.click();
    const setupWin = windows.at(-1);
    const setupEvent = { sender: setupWin.webContents };

    // Test connection to LAN server must succeed even though beforeRequestFilter is still locked to 12345.
    const testResult = await handlers.get("local:test-connection")(setupEvent, `127.0.0.1:${lanPort}`);
    assert.equal(testResult.ok, true);
    assert.equal(testResult.serverUrl, lanOrigin);

    // Switching to lan_client must succeed and load the LAN origin.
    const configured = await handlers.get("local:configure-network")(setupEvent, {
      mode: "lan_client",
      serverUrl: `127.0.0.1:${lanPort}`,
    });
    assert.equal(configured, true);
    assert.equal(windows.at(-1).url, `${lanOrigin}/`);
    assert.deepEqual(loadNetworkConfig(path.join(userData, "local-data")), {
      mode: "lan_client",
      serverUrl: lanOrigin,
    });
  } finally {
    server.close();
    fs.rmSync(userData, { recursive: true, force: true });
  }
});
