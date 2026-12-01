// Runs on a clean Windows CI runner against the installed application, not
// Electron source or a preinstalled Python. Uses disposable locally created data.
const { _electron } = require("playwright-core");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

async function main() {
  const executablePath = process.argv[2];
  assert(executablePath && fs.existsSync(executablePath), "Installed application is missing.");
  const password = crypto.randomBytes(24).toString("hex");
  const output = path.resolve(__dirname, "../../../..", "generated-artifacts/windows-smoke");
  fs.mkdirSync(output, { recursive: true });
  let application;
  const outside = [];
  const observe = (page) => page.on("request", (request) => {
    const url = request.url();
    if (/^https?:/.test(url) && !url.startsWith("http://127.0.0.1:")) outside.push(url);
  });
  try {
    application = await _electron.launch({ executablePath, timeout: 90000 });
    let page = await application.firstWindow({ timeout: 90000 });
    observe(page);
    await page.locator("#password").fill(password);
    await page.locator("#confirmation").fill(password);
    const nextWindow = application.waitForEvent("window", { timeout: 90000 });
    await page.locator("#submit").click();
    page = await nextWindow;
    observe(page);
    await page.getByTestId("input-username").fill("admin");
    await page.getByTestId("input-password").fill(password);
    await page.getByTestId("button-login").click();
    await page.waitForURL("**/dashboard", { timeout: 30000 });
    // Use the actual renderer's authenticated fetch, with its launch capability
    // and session, for a persistent stock write.
    const created = await page.evaluate(async () => {
      async function call(url, body) {
        const response = await fetch("/api" + url, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!response.ok) throw new Error("Local operation failed: " + response.status);
        return response.json();
      }
      const warehouse = await call("/warehouses", { code: "WIN-LOCAL", name: "مخزن اختبار محلي" });
      const item = await call("/items", {
        code: "WIN-ITEM", name: "صنف اختبار", unit: "قطعة", warehouse_id: warehouse.id,
      });
      return call("/receipts", {
        supplier: "اختبار Windows", receipt_date: "2026-12-01",
        details: [{ item_id: item.id, warehouse_id: warehouse.id, quantity: 7 }],
      });
    });
    assert(created.id > 0);
    await page.screenshot({ path: path.join(output, "installed-dashboard.png") });
    await application.close();
    application = await _electron.launch({ executablePath, timeout: 90000 });
    page = await application.firstWindow({ timeout: 90000 });
    observe(page);
    // Returning to login (not first-run setup) proves setup persisted.
    await page.getByTestId("input-username").fill("admin");
    await page.getByTestId("input-password").fill(password);
    await page.getByTestId("button-login").click();
    await page.waitForURL("**/dashboard", { timeout: 30000 });
    const balances = await page.evaluate(async () => {
      const response = await fetch("/api/inventory/balances");
      if (!response.ok) throw new Error("Local balance lookup failed.");
      return response.json();
    });
    assert.equal(balances.reduce((total, row) => total + row.quantity, 0), 7);
    assert.equal(outside.length, 0, "Application requested an internet resource.");
    fs.writeFileSync(path.join(output, "result.json"), JSON.stringify({
      installed: true, firstRunSetup: true, login: true, stockWrite: true,
      persistedAfterRestart: true, externalRequests: outside.length,
    }, null, 2));
    console.info("PASS: installed Windows application, first setup, login, stock write, restart, local persistence, no external requests.");
  } finally { if (application) await application.close(); }
}
main().catch((error) => {
  const message = error.message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  console.error(`::error title=Installed Windows application check failed::${message}`);
  process.exitCode = 1;
});
