// Exercise Electron's actual IPC orchestration without opening native windows.
// Database replacement is covered by the temporary-data Python process tests.
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

async function harness() {
  const handlers = new Map();
  const windows = [];
  const order = [];
  const state = {
    role: "admin", authenticated: true, fileCancelled: false, confirm: 1,
    maintenanceFails: false, stopFails: false,
  };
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
    hide() { order.push("hide"); }
    destroy() { this.emit("closed"); }
  }
  const local = new EventEmitter();
  Object.assign(local, {
    clearStorageData: async () => order.push("clear-cookies"),
    cookies: { set: async () => {} },
    webRequest: { onBeforeRequest: () => {} },
    setPermissionRequestHandler: () => {},
    fetch: async url => ({
      ok: url.endsWith("healthz") || state.authenticated,
      json: async () => ({ role_name: state.role }),
    }),
  });
  const app = new EventEmitter();
  Object.assign(app, {
    isPackaged: false, getPath: () => "/temporary-test",
    requestSingleInstanceLock: () => true,
    whenReady: () => ({ then: callback => { ready = callback; } }),
    quit: () => order.push("quit"),
  });
  const electron = {
    app, BrowserWindow: Window,
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    Menu: { setApplicationMenu: () => {}, buildFromTemplate: v => v },
    shell: { openPath: () => {} }, session: { fromPartition: () => local },
    dialog: {
      showOpenDialog: async () => ({ canceled: state.fileCancelled, filePaths: ["/selected.sqlite3"] }),
      showMessageBox: async (_window, opts) => {
        order.push(opts.type === "warning" ? "confirmation" : "success");
        if (opts.type === "warning" && state.revokeOnConfirm) state.authenticated = false;
        return { response: state.confirm };
      },
      showErrorBox: () => order.push("error"),
    },
  };
  const runtime = {
    startLocalRuntime: ({ maintenance }) => {
      const child = new EventEmitter();
      child.stdin = { end() {} };
      if (maintenance?.operation) {
        order.push(maintenance.operation);
        return {
          child, exited: Promise.resolve({ code: 0 }),
          ready: state.maintenanceFails && maintenance.operation === "restore"
            ? Promise.reject(new Error("safe failure"))
            : Promise.resolve({ result: maintenance.operation === "preview_restore"
              ? { filename: "selected.sqlite3", token: "private-token", sha256: "private-hash" }
              : { safety_backup: "/temporary-test/backups/before-restore.sqlite3" } }),
        };
      }
      order.push("launch");
      return {
        child, exited: Promise.resolve({ code: 0 }),
        ready: Promise.resolve({ origin: "http://127.0.0.1:12345", token: "capability" }),
        stop: async () => {
          order.push("stop");
          if (state.stopFails) throw new Error("cannot safely close");
          child.emit("exit", 0);
        },
      };
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../main.cjs"), "utf8"), {
    require: name => name === "electron" ? electron
      : name === "./local-runtime.cjs" ? runtime : require(name),
    __dirname: path.resolve(__dirname, ".."), process, setTimeout,
  });
  await ready();
  const event = () => ({
    sender: windows.at(-1).webContents,
    senderFrame: windows.at(-1).webContents.mainFrame,
  });
  return { state, order, windows, event, call: (name, ...args) => handlers.get(name)(...args) };
}

test("rejects unauthorized users, other windows, and subframes", async () => {
  const h = await harness();
  h.state.role = "storekeeper";
  await assert.rejects(h.call("local:preview-restore", h.event()), /مدير/);
  h.state.role = "admin";
  h.state.authenticated = false;
  await assert.rejects(h.call("local:preview-restore", h.event()), /مدير/);
  h.state.authenticated = true;
  await assert.rejects(h.call("local:preview-restore", { sender: {} }), /مصرح/);
  await assert.rejects(h.call("local:preview-restore", { ...h.event(), senderFrame: {} }), /مصرح/);
  assert(!h.order.includes("preview_restore"));
});

test("cancellation and missing typed confirmation do not stop the server", async () => {
  const h = await harness();
  h.state.fileCancelled = true;
  assert.equal(await h.call("local:preview-restore", h.event()), null);
  h.state.fileCancelled = false;
  const preview = await h.call("local:preview-restore", h.event());
  assert.equal(preview.token, undefined);
  assert.equal(preview.sha256, undefined);
  await assert.rejects(h.call("local:restore", h.event(), "wrong"), /عاين/);
  h.state.confirm = 0;
  const result = await h.call("local:restore", h.event(), "استبدال بيانات الجهاز");
  assert(result.cancelled);
  assert(!h.order.includes("stop"));
  assert(!h.order.includes("restore"));
});

test("restore stops the server before replacement then clears cookies and reopens", async () => {
  const h = await harness();
  await h.call("local:preview-restore", h.event());
  const result = await h.call("local:restore", h.event(), "استبدال بيانات الجهاز");
  assert(result.restored);
  assert(h.order.indexOf("confirmation") < h.order.indexOf("stop"));
  assert(h.order.indexOf("stop") < h.order.indexOf("restore"));
  assert(h.order.indexOf("restore") < h.order.lastIndexOf("launch"));
  assert(h.order.lastIndexOf("launch") < h.order.lastIndexOf("clear-cookies"));
  assert(!h.order.includes("quit"));
  // Closing the old window must not clear the new window's identity.
  await h.call("local:preview-restore", h.event());
});

test("failed safe shutdown never starts replacement and returns to login", async () => {
  const h = await harness();
  await h.call("local:preview-restore", h.event());
  h.state.stopFails = true;
  const result = await h.call("local:restore", h.event(), "استبدال بيانات الجهاز");
  assert(!result.restored);
  assert(!h.order.includes("restore"));
  assert(h.order.includes("error"));
  assert.equal(h.windows.length, 2);
});

test("failed restore reopens the app and discards its preview", async () => {
  const h = await harness();
  await h.call("local:preview-restore", h.event());
  h.state.maintenanceFails = true;
  const result = await h.call("local:restore", h.event(), "استبدال بيانات الجهاز");
  assert(!result.restored);
  assert(h.order.includes("error"));
  assert.equal(h.windows.length, 2);
  await assert.rejects(h.call("local:restore", h.event(), "استبدال بيانات الجهاز"), /عاين/);
});

test("rechecks authorization after native confirmation", async () => {
  const h = await harness();
  await h.call("local:preview-restore", h.event());
  h.state.revokeOnConfirm = true;
  await assert.rejects(h.call("local:restore", h.event(), "استبدال بيانات الجهاز"), /مدير/);
  assert(!h.order.includes("stop"));
  assert(!h.order.includes("restore"));
});

test("concurrent requests cannot swap a preview during confirmation", async () => {
  const h = await harness();
  const first = h.call("local:preview-restore", h.event());
  await assert.rejects(h.call("local:preview-restore", h.event()), /قيد التنفيذ/);
  await assert.rejects(h.call("local:restore", h.event(), "استبدال بيانات الجهاز"), /قيد التنفيذ/);
  await first;
});
