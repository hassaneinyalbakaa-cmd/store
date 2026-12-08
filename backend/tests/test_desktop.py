"""Exercise the actual local process against a throwaway SQLite database.

The same tests target the frozen runtime when it has been built; no Replit
database, production account, or external service is used.
"""
from http.cookiejar import Cookie, CookieJar
from contextlib import closing
import json
import os
from pathlib import Path
import queue
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from urllib.error import HTTPError, URLError
from urllib.request import build_opener, HTTPCookieProcessor, Request

ROOT = Path(__file__).resolve().parents[2]


def runtime_command():
    frozen = ROOT / "desktop/warehouse-management/resources/runtime/warehouse-api"
    frozen /= "warehouse-api.exe" if os.name == "nt" else "warehouse-api"
    if frozen.is_file() and os.environ.get("WAREHOUSE_TEST_SOURCE") != "1":
        return [str(frozen)]
    return [sys.executable, "-m", "backend.desktop"]


class DesktopIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.data = Path(self.temporary.name) / "data"
        self.web = ROOT / "desktop/warehouse-management/resources/web"
        if not self.web.is_dir():
            self.web = Path(self.temporary.name) / "web"
            (self.web / "assets").mkdir(parents=True)
            (self.web / "index.html").write_text("<html>Offline test interface</html>")
        self.password = secrets.token_urlsafe(24)
        self.child = None
        self.addCleanup(self.stop)

    def start(self, password=None):
        command = runtime_command()
        self.token = secrets.token_urlsafe(48)
        env = dict(os.environ, DATABASE_URL="postgresql://unreachable.invalid/never",
                   PYTHONUTF8="1", PYTHONIOENCODING="utf-8")
        self.child = subprocess.Popen(
            command, cwd=ROOT, env=env, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            encoding="utf8",
        )
        self.child.stdin.write(json.dumps({
            "data_directory": str(self.data), "web_directory": str(self.web),
            "token": self.token, "password": password,
        }) + "\n")
        self.child.stdin.flush()
        output = queue.Queue()
        threading.Thread(target=lambda: output.put(self.child.stdout.readline()),
                         daemon=True).start()
        try:
            line = output.get(timeout=60)
            event = json.loads(line)
        except Exception:
            self.fail("Local process did not start successfully.")
        if event["status"] == "setup_required":
            return event
        self.base = f"http://127.0.0.1:{event['port']}"
        self.jar = CookieJar()
        self.jar.set_cookie(Cookie(
            0, "warehouse_local", self.token, None, False, "127.0.0.1",
            False, False, "/", True, False, None, True, None, None, {}, False,
        ))
        self.client = build_opener(HTTPCookieProcessor(self.jar))
        for _ in range(100):
            try:
                self.request("GET", "/healthz")
                return event
            except URLError:
                time.sleep(.1)
        self.fail("Local process never became healthy.")

    def stop(self):
        if self.child:
            self.child.stdin.close()
            try:
                self.child.wait(timeout=8)
            except subprocess.TimeoutExpired:
                self.child.kill()
                self.child.wait(timeout=8)
            self.child.stdout.close()
            self.child.stderr.close()
            self.child = None

    def request(self, method, path, body=None, headers=None, raw=False):
        request = Request(
            self.base + "/api" + path, method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Content-Type": "application/json", **(headers or {})},
        )
        with self.client.open(request, timeout=30) as response:
            value = response.read()
            return value if raw else json.loads(value)

    def login(self):
        account = self.request("POST", "/auth/login",
                               {"username": "admin", "password": self.password})
        self.assertEqual(account["username"], "admin")

    def test_first_run_requires_private_setup(self):
        self.assertEqual(self.start()["status"], "setup_required")
        self.assertFalse((self.data / "warehouse.sqlite3").exists())

    def test_local_data_survives_restart_and_backup(self):
        self.start(self.password)
        self.login()
        self.assertEqual(self.request("GET", "/auth/me")["username"], "admin")
        warehouse = self.request("POST", "/warehouses",
                                 {"code": "LOCAL", "name": "مخزن محلي", "warehouse_type": "main"})
        item = self.request("POST", "/items", {
            "code": "OFFLINE-1", "name": "صنف محلي", "unit": "قطعة",
            "warehouse_id": warehouse["id"],
        })
        receipt = self.request("POST", "/receipts", {
            "receipt_date": "2026-12-01", "supplier": "مورد محلي",
            "details": [{"item_id": item["id"], "warehouse_id": warehouse["id"], "quantity": 20}],
        })
        self.assertGreater(receipt["id"], 0)
        balances = self.request("GET", "/inventory/balances")
        self.assertEqual(sum(row["quantity"] for row in balances), 20)
        secondary = self.request("POST", "/warehouses",
                                 {"code": "BRANCH", "name": "مخزن ثانٍ"})
        transfer = self.request("POST", "/transfers", {
            "source_warehouse_id": warehouse["id"],
            "destination_warehouse_id": secondary["id"],
            "item_id": item["id"], "quantity": 3, "reason": "اختبار محلي",
        })
        self.request("POST", f"/transfers/{transfer['id']}/send")
        self.request("POST", f"/transfers/{transfer['id']}/receive", {})
        self.request("POST", f"/transfers/{transfer['id']}/complete")
        stocktake = self.request("POST", "/stocktakes", {
            "stocktake_type": "full", "warehouse_id": warehouse["id"],
            "stocktake_date": "2026-12-01",
        })
        for line in stocktake["lines"]:
            self.request("POST", f"/stocktakes/{stocktake['id']}/lines/{line['id']}/count",
                         {"actual_quantity": line["system_quantity"]})
        self.request("POST", f"/stocktakes/{stocktake['id']}/complete")
        self.assertTrue(self.request("GET", "/reports/inventory-balance/export?format=xlsx", raw=True).startswith(b"PK"))
        self.assertTrue(self.request("GET", "/reports/inventory-balance/export?format=pdf", raw=True).startswith(b"%PDF"))
        backup = self.request("POST", "/backups", {})
        content = self.request("GET", f"/backups/{backup['id']}/download", raw=True)
        self.assertTrue(content.startswith(b"SQLite format 3"))
        with closing(sqlite3.connect(self.data / "backups" / backup["filename"])) as db:
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertEqual(db.execute("SELECT COUNT(*) FROM receipts").fetchone()[0], 1)
        self.request("POST", "/auth/logout")
        with self.assertRaises(HTTPError) as error:
            self.request("GET", "/auth/me")
        self.assertEqual(error.exception.code, 401)
        self.stop()
        self.start()  # No password or internet required on subsequent starts.
        self.login()
        self.assertEqual(len(self.request("GET", "/receipts")), 1)
        self.assertEqual(len(self.request("GET", "/backups")), 1)
        self.assertEqual(sum(row["quantity"] for row in self.request("GET", "/inventory/balances")), 20)

    def test_rejects_foreign_origin_host_and_missing_capability(self):
        self.start(self.password)
        for headers in ({"Origin": "https://untrusted.invalid"},
                        {"Host": "rebound.invalid"}):
            with self.assertRaises(HTTPError) as error:
                self.request("GET", "/healthz", headers=headers)
            self.assertEqual(error.exception.code, 403)
        self.client = build_opener()
        with self.assertRaises(HTTPError) as error:
            self.request("GET", "/healthz")
        self.assertEqual(error.exception.code, 403)

    def test_existing_database_rejects_unknown_schema(self):
        self.data.mkdir(parents=True)
        with closing(sqlite3.connect(self.data / "warehouse.sqlite3")) as db:
            db.execute("PRAGMA user_version=999")
        with self.assertRaises(AssertionError):
            self.start()

    def test_windows_sqlite_url_preserves_drive_and_slashes(self):
        # Exercise Windows URL syntax even when this regression runs on Linux.
        env = dict(os.environ, DATABASE_URL="sqlite+aiosqlite:///:memory:",
                   SESSION_SECRET="synthetic-unit-test-only")
        result = subprocess.run(
            [sys.executable, "-c",
             "from backend.app.db import _async_database_url; "
             "from sqlalchemy.engine import make_url; "
             "url='sqlite+aiosqlite:///C:/Users/Test/local-data/warehouse.sqlite3'; "
             "assert _async_database_url(url) == url; "
             "assert make_url(_async_database_url(url)).database == "
             "'C:/Users/Test/local-data/warehouse.sqlite3'"],
            cwd=ROOT, env=env, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, "Windows SQLite URL must retain its three slashes.")

    def maintenance(self, **payload):
        result = subprocess.run(
            runtime_command(), cwd=ROOT, input=json.dumps({
                "data_directory": str(self.data), **payload,
            }) + "\n", text=True, encoding="utf8", capture_output=True, timeout=60,
        )
        self.assertEqual(result.returncode, 0)
        return json.loads(result.stdout.splitlines()[0])

    def test_restore_closes_connections_preserves_safety_and_restarts(self):
        self.start(self.password)
        self.login()
        self.request("POST", "/warehouses", {"code": "BEFORE", "name": "نسخة قديمة"})
        backup = self.request("POST", "/backups", {})
        source = self.data / "backups" / backup["filename"]
        preview = self.maintenance(operation="preview_restore", source=str(source))
        self.assertEqual(preview["status"], "maintenance_done")
        info = preview["result"]
        self.assertEqual(info["warehouses"], 1)
        self.assertEqual(info["date_source"], "snapshot")
        self.request("POST", "/warehouses", {"code": "AFTER", "name": "بيانات أحدث"})
        # Preserve a session from the source backup to prove it is revoked.
        old_sessions = [cookie for cookie in self.jar if cookie.name != "warehouse_local"]
        child = self.child
        self.stop()
        self.assertEqual(child.returncode, 0, "Serving process must drain and exit cleanly")
        restored = self.maintenance(
            operation="restore", restore_token=info["token"], sha256=info["sha256"],
        )
        self.assertEqual(restored["status"], "maintenance_done")
        safety = Path(restored["result"]["safety_backup"])
        with closing(sqlite3.connect(safety)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM warehouses").fetchone()[0], 2)
        self.assertTrue(source.is_file())
        self.start()
        for cookie in old_sessions:
            self.jar.set_cookie(cookie)
        with self.assertRaises(HTTPError) as error:
            self.request("GET", "/auth/me")
        self.assertEqual(error.exception.code, 401)
        self.login()
        self.assertEqual([row["code"] for row in self.request("GET", "/warehouses")], ["BEFORE"])
        next_backup = self.request("POST", "/backups", {})
        self.assertNotEqual(next_backup["filename"], backup["filename"])
        self.assertEqual(source.read_bytes()[:16], b"SQLite format 3\x00")
        # Restoring the safety copy is the same supported operation.
        self.stop()
        info = self.maintenance(operation="preview_restore", source=str(safety))["result"]
        self.assertEqual(self.maintenance(
            operation="restore", restore_token=info["token"], sha256=info["sha256"]
        )["status"], "maintenance_done")
        self.start()
        self.login()
        self.assertEqual(len(self.request("GET", "/warehouses")), 2)


if __name__ == "__main__":
    unittest.main()
