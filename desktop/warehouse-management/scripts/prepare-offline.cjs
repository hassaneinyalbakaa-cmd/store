const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const desktop = path.resolve(__dirname, "..");
const root = path.resolve(desktop, "../..");
const resources = path.join(desktop, "resources");

function run(command, args, env = {}) {
  const result = spawnSync(command, args, {
    cwd: root, env: { ...process.env, ...env }, stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.error || result.status !== 0) throw new Error(`Offline build failed: ${command}`);
}

run("pnpm", ["--filter", "@workspace/warehouse-management", "run", "build"], {
  NODE_ENV: "production", PORT: "5173", BASE_PATH: "/",
});
const web = path.join(root, "artifacts/warehouse-management/dist/public");
const html = fs.readFileSync(path.join(web, "index.html"), "utf8");
if (/https?:\/\//i.test(html)) throw new Error("The bundled page still references an external resource.");
fs.mkdirSync(resources, { recursive: true });
fs.rmSync(path.join(resources, "web"), { recursive: true, force: true });
fs.cpSync(web, path.join(resources, "web"), { recursive: true });
run("uv", ["run", "--frozen", "pyinstaller", "--noconfirm", "--clean", "--onedir",
  "--name", "warehouse-api", "--paths", root,
  "--collect-submodules", "backend",
  "--collect-all", "aiosqlite",
  "--collect-all", "argon2",
  "--collect-all", "pwdlib",
  "--hidden-import", "sqlalchemy.dialects.sqlite.aiosqlite",
  "--hidden-import", "sqlalchemy.dialects.postgresql.asyncpg",
  "--distpath", path.join(resources, "runtime"),
  "--workpath", path.join(root, "generated-artifacts", "pyinstaller"),
  "--specpath", path.join(root, "generated-artifacts"),
  path.join(root, "backend", "desktop.py")]);
const executable = path.join(resources, "runtime", "warehouse-api",
  process.platform === "win32" ? "warehouse-api.exe" : "warehouse-api");
if (!fs.existsSync(executable)) throw new Error("Frozen local backend was not produced.");
