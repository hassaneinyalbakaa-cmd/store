const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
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
