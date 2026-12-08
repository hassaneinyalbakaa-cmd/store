"""Restore safety tests exclusively against temporary SQLite files."""
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import patch

from sqlalchemy import create_engine

from backend.app.local_backups import (
    copy_database, fingerprint, inspect_database, prepare_restore, restore_database,
)
from backend.app.models import Base


class LocalRestoreSafetyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.database = self.root / "warehouse.sqlite3"
        engine = create_engine("sqlite:///" + str(self.database))
        Base.metadata.create_all(engine)
        engine.dispose()
        with closing(sqlite3.connect(self.database)) as db:
            db.execute("PRAGMA user_version=1")
            db.execute("INSERT INTO roles(id,name,display_name,description) VALUES(1,'admin','مدير','')")
            db.execute("INSERT INTO users(id,username,display_name,password_hash,role_id,is_active) "
                       "VALUES(1,'admin','مدير','synthetic-hash',1,1)")
            db.execute("INSERT INTO warehouses(id,code,name,warehouse_type,is_active,description) "
                       "VALUES(1,'OLD','قديم','main',1,'')")
            db.commit()
        self.source = self.root / "saved.sqlite3"
        copy_database(str(self.database), self.source)

    def restore(self, info):
        return restore_database(self.root, info["token"], info["sha256"])

    def assert_current_unchanged(self, before):
        self.assertEqual(fingerprint(self.database), before)

    def test_invalid_files_and_versions_never_change_current_database(self):
        before = fingerprint(self.database)
        bad = self.root / "corrupt.sqlite3"
        bad.write_bytes(b"not a SQLite file")
        with self.assertRaises(sqlite3.DatabaseError):
            prepare_restore(self.root, bad)
        with self.assertRaises(sqlite3.OperationalError):
            prepare_restore(self.root, self.root / "absent.sqlite3")
        self.assertFalse((self.root / "absent.sqlite3").exists())
        for version in (0, 2, 999):
            with closing(sqlite3.connect(self.source)) as db:
                db.execute(f"PRAGMA user_version={version}")
            with self.assertRaisesRegex(ValueError, "إصدار"):
                prepare_restore(self.root, self.source)
        self.assert_current_unchanged(before)

    def test_missing_schema_foreign_keys_and_inactive_admin_are_rejected(self):
        before = fingerprint(self.database)
        for statement in (
            "DROP TABLE items",
            "UPDATE users SET role_id=999",
            "UPDATE users SET is_active=0",
        ):
            copy_database(str(self.database), self.source)
            with closing(sqlite3.connect(self.source)) as db:
                db.execute(statement)
                db.commit()
            with self.assertRaises(ValueError):
                inspect_database(self.source)
        self.assert_current_unchanged(before)

    def test_preview_is_stable_even_if_selected_file_changes(self):
        modified = self.source.stat().st_mtime
        info = prepare_restore(self.root, self.source)
        self.assertEqual(info["date_source"], "file_modified")
        self.assertIn("backup_date", info)
        self.assertGreater(modified, 0)
        self.source.write_bytes(b"changed after preview")
        self.restore(info)
        self.assertEqual(inspect_database(self.database)["warehouses"], 1)
        with self.assertRaises(FileNotFoundError):
            self.restore(info)  # One-use staged copy.

    def test_tampering_expiration_and_path_traversal_fail_closed(self):
        before = fingerprint(self.database)
        info = prepare_restore(self.root, self.source)
        pending = self.root / "restore-staging" / f"restore-{info['token']}.sqlite3"
        with pending.open("ab") as handle:
            handle.write(b"tampered")
        with self.assertRaisesRegex(ValueError, "تغيرت"):
            self.restore(info)
        info = prepare_restore(self.root, self.source)
        pending = self.root / "restore-staging" / f"restore-{info['token']}.sqlite3"
        os.utime(pending, (time.time() - 3700,) * 2)
        with self.assertRaises(ValueError):
            self.restore(info)
        with self.assertRaises(ValueError):
            restore_database(self.root, "../../warehouse", "a" * 64)
        with self.assertRaises(ValueError):
            prepare_restore(self.root, self.database)
        self.assert_current_unchanged(before)

    def test_replace_or_safety_copy_failure_keeps_current_data(self):
        info = prepare_restore(self.root, self.source)
        before = fingerprint(self.database)
        with patch("backend.app.local_backups.copy_database", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.restore(info)
        self.assert_current_unchanged(before)
        with patch("backend.app.local_backups.os.replace", side_effect=PermissionError("locked")):
            with self.assertRaises(PermissionError):
                self.restore(info)
        self.assert_current_unchanged(before)
        self.assertTrue(list((self.root / "backups").glob("before-restore-*.sqlite3")))
        self.assertFalse(list(self.root.glob(".restoring-*")))

    def test_backup_includes_committed_wal_data(self):
        with closing(sqlite3.connect(self.database)) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("INSERT INTO warehouses(id,code,name,warehouse_type,is_active,description) "
                       "VALUES(2,'NEW','جديد','main',1,'')")
            db.commit()
            target = self.root / "wal.sqlite3"
            copy_database(str(self.database), target)
            self.assertEqual(inspect_database(target)["warehouses"], 2)


if __name__ == "__main__":
    unittest.main()
