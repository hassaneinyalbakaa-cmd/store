document.getElementById("setup").addEventListener("submit", async (event) => {
  event.preventDefault();
  const password = document.getElementById("password");
  const confirmation = document.getElementById("confirmation");
  const error = document.getElementById("error");
  const button = document.getElementById("submit");
  error.textContent = "";
  if (password.value !== confirmation.value) {
    error.textContent = "كلمتا المرور غير متطابقتين.";
    return;
  }
  button.disabled = true;
  button.textContent = "جارٍ تهيئة قاعدة البيانات المحلية…";
  try {
    await window.warehouseDesktop.initialize(password.value);
    password.value = "";
    confirmation.value = "";
  } catch {
    error.textContent = "تعذر الإعداد. تحقق من صلاحية الكتابة في مجلد بيانات المستخدم وأعد المحاولة.";
    button.disabled = false;
    button.textContent = "إنشاء قاعدة البيانات وفتح البرنامج";
  }
});
