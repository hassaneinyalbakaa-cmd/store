const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const path = require("node:path");
const fs = require("node:fs");

function startLocalRuntime({ resources, dataDirectory, password }) {
  const executable = path.join(resources, "runtime", "warehouse-api",
    process.platform === "win32" ? "warehouse-api.exe" : "warehouse-api");
  const webDirectory = path.join(resources, "web");
  if (!fs.existsSync(executable) || !fs.existsSync(path.join(webDirectory, "index.html"))) {
    throw new Error("ملفات التشغيل المحلية ناقصة. أعد تثبيت النسخة المستقلة.");
  }
  const token = crypto.randomBytes(48).toString("hex");
  const child = spawn(executable, [], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
  });
  child.stdin.on("error", () => {});
  child.stdin.write(JSON.stringify({
    token, password, data_directory: dataDirectory, web_directory: webDirectory,
  }) + "\n");
  let buffer = "";
  let settled = false;
  const ready = new Promise((resolve, reject) => {
    const fail = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error("تعذر بدء النظام المحلي. لم تُحذف بياناتك. أعد تشغيل البرنامج."));
    };
    const timer = setTimeout(() => { child.kill(); fail(); }, 90000);
    child.on("error", fail);
    child.on("exit", fail);
    child.stderr.on("data", () => {}); // Never forward bootstrap or sensitive diagnostics.
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > 32768) { child.kill(); fail(); return; }
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (settled) continue;
        if (event.status === "setup_required") {
          settled = true;
          clearTimeout(timer);
          resolve({ setupRequired: true });
        } else if (event.status === "ready" &&
                   Number.isInteger(event.port) && event.port > 0 && event.port < 65536) {
          settled = true;
          clearTimeout(timer);
          resolve({ origin: `http://127.0.0.1:${event.port}`, token });
        }
      }
    });
  });
  return { child, ready, stop: () => { child.stdin.end(); child.kill(); } };
}
module.exports = { startLocalRuntime };
