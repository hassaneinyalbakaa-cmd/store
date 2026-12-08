const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function harness() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.write = () => {};
  child.stdin.end = () => { child.ended = true; };
  child.kill = () => {
    child.killed = true;
    queueMicrotask(() => child.emit("close", null, "SIGTERM"));
  };
  const timers = new Map();
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../local-runtime.cjs"), "utf8"), {
    require: name => name === "node:child_process" ? { spawn: () => child }
      : name === "node:fs" ? { existsSync: () => true } : require(name),
    module, process, Promise,
    setTimeout: (callback, ms) => {
      const timer = { unref() {} };
      timers.set(timer, { callback, ms });
      return timer;
    },
    clearTimeout: timer => timers.delete(timer),
  });
  return {
    child, timers,
    start: maintenance => module.exports.startLocalRuntime({
      resources: "/test/resources", dataDirectory: "/test/data", maintenance,
    }),
  };
}

test("safe stop waits for process closure rather than killing it", async () => {
  const h = harness();
  const runtime = h.start();
  h.child.stdout.emit("data", Buffer.from('{"status":"ready","port":12345}\n'));
  assert.equal((await runtime.ready).origin, "http://127.0.0.1:12345");
  let stopped = false;
  const stopping = runtime.stop().then(() => { stopped = true; });
  assert(h.child.ended);
  assert(!h.child.killed);
  h.child.emit("exit", 0, null);
  await Promise.resolve();
  assert(!stopped, "Exit alone is not sufficient; pipe closure must finish.");
  h.child.emit("close", 0, null);
  await stopping;
  assert(stopped);
  assert.equal(h.timers.size, 0);
});

test("forced shutdown rejects instead of granting permission to restore", async () => {
  const h = harness();
  const runtime = h.start();
  h.child.stdout.emit("data", Buffer.from('{"status":"ready","port":12345}\n'));
  await runtime.ready;
  const stopping = runtime.stop();
  const timeout = [...h.timers.values()].find(t => t.ms === 20000);
  timeout.callback();
  await assert.rejects(stopping, /لم تُنفذ الاستعادة/);
  assert(h.child.killed);
  await runtime.exited;
});

test("maintenance errors are returned explicitly and no ready origin is invented", async () => {
  const h = harness();
  const runtime = h.start({ operation: "restore" });
  h.child.stdout.emit("data", Buffer.from('{"status":"maintenance_error","message":"نسخة غير سليمة"}\n'));
  await assert.rejects(runtime.ready, /نسخة غير سليمة/);
  h.child.emit("close", 0, null);
  assert.equal((await runtime.exited).code, 0);
});
