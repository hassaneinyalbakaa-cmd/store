const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_LAN_PORT = 8080;
const CONFIG_FILENAME = "network-config.json";
const VALID_MODES = new Set(["standalone", "lan_server", "lan_client"]);

function validateLanPort(port) {
  const numeric = typeof port === "string" ? Number.parseInt(port.trim(), 10) : port;
  if (!Number.isInteger(numeric) || numeric < 1024 || numeric > 65535) {
    throw new Error("رقم المنفذ غير صالح. اختر رقمًا بين 1024 و65535.");
  }
  return numeric;
}

function normalizeServerUrl(input) {
  if (typeof input !== "string" || !input.trim()) {
    throw new Error("أدخل عنوان IP الخاص بالجهاز الرئيسي (مثل 192.168.1.50:8080).");
  }
  let raw = input.trim();
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw);
  if (!hasScheme) {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(?:\/|$))/.test(raw)) {
      throw new Error("يُسمح فقط بعناوين http أو https للشبكة المحلية.");
    }
    raw = `http://${raw}`;
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("عنوان الجهاز الرئيسي غير صالح. مثال صحيح: 192.168.1.50:8080");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("يُسمح فقط بعناوين http أو https للشبكة المحلية.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("لا تُضمّن اسم مستخدم أو كلمة مرور في العنوان.");
  }
  if (!parsed.hostname) {
    throw new Error("أدخل عنوان IP أو اسم الجهاز الرئيسي.");
  }
  if (!hasScheme && !parsed.port) {
    parsed.port = String(DEFAULT_LAN_PORT);
  }
  return parsed.origin;
}

function validateNetworkConfig(config) {
  if (!config || typeof config !== "object") {
    return { mode: "standalone" };
  }
  const mode = config.mode || "standalone";
  if (!VALID_MODES.has(mode)) {
    throw new Error("وضع الشبكة غير مدعوم.");
  }
  if (mode === "standalone") {
    return { mode: "standalone" };
  }
  if (mode === "lan_server") {
    return { mode: "lan_server", port: validateLanPort(config.port ?? DEFAULT_LAN_PORT) };
  }
  return { mode: "lan_client", serverUrl: normalizeServerUrl(config.serverUrl) };
}

function configPath(dataDirectory) {
  return path.join(dataDirectory, CONFIG_FILENAME);
}

function loadNetworkConfig(dataDirectory) {
  try {
    const file = configPath(dataDirectory);
    if (!fs.existsSync(file)) return { mode: "standalone" };
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return validateNetworkConfig(parsed);
  } catch {
    return { mode: "standalone" };
  }
}

function saveNetworkConfig(dataDirectory, config) {
  const normalized = validateNetworkConfig(config);
  fs.mkdirSync(dataDirectory, { recursive: true });
  const target = configPath(dataDirectory);
  const temporary = `${target}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(normalized, null, 2) + "\n", "utf8");
  fs.renameSync(temporary, target);
  return normalized;
}

function isPrivateLanIpv4(address) {
  if (address.startsWith("192.168.") || address.startsWith("10.")) return true;
  const match = /^172\.(\d+)\./.exec(address);
  if (match) {
    const second = Number(match[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

function getLanAddresses(interfaces = os.networkInterfaces()) {
  const results = [];
  const seen = new Set();
  for (const [name, entries] of Object.entries(interfaces || {})) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      if (entry.family !== "IPv4" && entry.family !== 4) continue;
      if (!entry.address || entry.address.startsWith("169.254.")) continue;
      if (seen.has(entry.address)) continue;
      seen.add(entry.address);
      results.push({ interfaceName: name, address: entry.address, isPrivate: isPrivateLanIpv4(entry.address) });
    }
  }
  results.sort((a, b) => Number(b.isPrivate) - Number(a.isPrivate) || a.address.localeCompare(b.address));
  return results.map(({ interfaceName, address }) => ({ interfaceName, address }));
}

module.exports = {
  DEFAULT_LAN_PORT,
  validateLanPort,
  normalizeServerUrl,
  validateNetworkConfig,
  loadNetworkConfig,
  saveNetworkConfig,
  getLanAddresses,
};
