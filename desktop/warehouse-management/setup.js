const form = document.getElementById("setup");
const serverSection = document.getElementById("server-section");
const clientSection = document.getElementById("client-section");
const passwordSection = document.getElementById("password-section");
const lanPortInput = document.getElementById("lan-port");
const lanIpsBox = document.getElementById("lan-ips");
const serverUrlInput = document.getElementById("server-url");
const testBtn = document.getElementById("test-btn");
const testStatus = document.getElementById("test-status");
const passwordInput = document.getElementById("password");
const confirmationInput = document.getElementById("confirmation");
const submitBtn = document.getElementById("submit");
const errorBox = document.getElementById("error");
const pageTitle = document.getElementById("page-title");

let state = {
  initialized: false,
  isSettingsMode: false,
  config: { mode: "standalone" },
  lanAddresses: [],
};

function selectedMode() {
  const checked = form.querySelector('input[name="mode"]:checked');
  return checked ? checked.value : "standalone";
}

function renderLanAddresses() {
  const port = Number.parseInt(lanPortInput.value, 10) || 8080;
  if (!state.lanAddresses || state.lanAddresses.length === 0) {
    lanIpsBox.textContent = `http://<IP-هذا-الجهاز>:${port}`;
    return;
  }
  lanIpsBox.textContent = state.lanAddresses
    .map((entry) => `http://${entry.address}:${port}`)
    .join("\n");
}

function updateVisibility() {
  const mode = selectedMode();
  const needsPassword = !state.initialized && mode !== "lan_client";
  serverSection.classList.toggle("hidden", mode !== "lan_server");
  clientSection.classList.toggle("hidden", mode !== "lan_client");
  passwordSection.classList.toggle("hidden", !needsPassword);
  passwordInput.required = needsPassword;
  confirmationInput.required = needsPassword;
  serverUrlInput.required = mode === "lan_client";
  errorBox.textContent = "";
  if (mode === "lan_server") renderLanAddresses();

  if (mode === "lan_client") {
    submitBtn.textContent = "حفظ العنوان والاتصال بالجهاز الرئيسي";
  } else if (needsPassword) {
    submitBtn.textContent = mode === "lan_server"
      ? "إنشاء قاعدة البيانات وتشغيل خادم الشبكة المحلية"
      : "إنشاء قاعدة البيانات وفتح البرنامج";
  } else {
    submitBtn.textContent = "حفظ وتطبيق إعدادات الشبكة";
  }
}

for (const radio of form.querySelectorAll('input[name="mode"]')) {
  radio.addEventListener("change", updateVisibility);
}
lanPortInput.addEventListener("input", renderLanAddresses);

testBtn.addEventListener("click", async () => {
  testStatus.textContent = "";
  testStatus.className = "";
  testBtn.disabled = true;
  testBtn.textContent = "جارٍ فحص الاتصال…";
  try {
    const result = await window.warehouseDesktop.testConnection(serverUrlInput.value);
    testStatus.textContent = `تم الاتصال بنجاح بالجهاز الرئيسي (${result.serverUrl})`;
    testStatus.className = "ok";
    serverUrlInput.value = result.serverUrl;
  } catch (err) {
    testStatus.textContent = err?.message || "تعذر الاتصال بالجهاز الرئيسي. تأكد من العنوان والشبكة وجدار الحماية.";
    testStatus.className = "err";
  } finally {
    testBtn.disabled = false;
    testBtn.textContent = "اختبار الاتصال بالجهاز الرئيسي";
  }
});

async function loadState() {
  if (!window.warehouseDesktop?.getNetworkState) {
    updateVisibility();
    return;
  }
  try {
    state = await window.warehouseDesktop.getNetworkState();
    if (state.isSettingsMode) {
      pageTitle.textContent = "إعدادات الشبكة والربط (IP)";
    }
    const mode = state.config?.mode || "standalone";
    const radio = form.querySelector(`input[name="mode"][value="${mode}"]`);
    if (radio) radio.checked = true;
    if (state.config?.port) lanPortInput.value = String(state.config.port);
    if (state.config?.serverUrl) serverUrlInput.value = state.config.serverUrl;
  } catch {
    // Fallback to default standalone first-run state.
  }
  updateVisibility();
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  errorBox.textContent = "";
  const mode = selectedMode();
  const needsPassword = !state.initialized && mode !== "lan_client";

  if (needsPassword && passwordInput.value !== confirmationInput.value) {
    errorBox.textContent = "كلمتا المرور غير متطابقتين.";
    return;
  }

  submitBtn.disabled = true;
  const previousLabel = submitBtn.textContent;
  submitBtn.textContent = mode === "lan_client"
    ? "جارٍ الاتصال بالجهاز الرئيسي…"
    : "جارٍ تهيئة النظام المحلي…";

  try {
    if (!state.initialized && mode === "standalone" && !state.isSettingsMode) {
      await window.warehouseDesktop.initialize(passwordInput.value);
    } else {
      await window.warehouseDesktop.configureNetwork({
        mode,
        port: mode === "lan_server" ? Number.parseInt(lanPortInput.value, 10) : undefined,
        serverUrl: mode === "lan_client" ? serverUrlInput.value : undefined,
        password: needsPassword ? passwordInput.value : undefined,
      });
    }
    passwordInput.value = "";
    confirmationInput.value = "";
  } catch (err) {
    errorBox.textContent = err?.message || "تعذر الإعداد. تحقق من البيانات وأعد المحاولة.";
    submitBtn.disabled = false;
    submitBtn.textContent = previousLabel;
  }
});

loadState();
