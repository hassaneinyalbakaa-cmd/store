"""Online SQLite snapshots for the independently installed desktop only."""
import asyncio
from contextlib import closing
from datetime import datetime, timezone
import hashlib
import os
from pathlib import Path
import re
import sqlite3
import time
from uuid import uuid4

from sqlalchemy.engine import make_url

from .config import get_settings
from .models import BackupRecord

SCHEMA_VERSION = 1


def readonly_database(path: Path):
    return sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=30)


def inspect_database(path: Path) -> dict:
    """Validate an untrusted SQLite file without ever migrating or writing it."""
    from .models import Base

    with closing(readonly_database(path)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise ValueError("النسخة تالفة أو لم تجتز فحص السلامة.")
        version = db.execute("PRAGMA user_version").fetchone()[0]
        if version != SCHEMA_VERSION:
            raise ValueError("إصدار النسخة غير متوافق مع هذا البرنامج.")
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        for table in Base.metadata.sorted_tables:
            if table.name not in tables:
                raise ValueError("الملف ليس نسخة كاملة من نظام المخزن.")
            columns = {row[1] for row in db.execute(f'PRAGMA table_info("{table.name}")')}
            if not set(table.columns.keys()).issubset(columns):
                raise ValueError("بنية النسخة غير متوافقة مع النظام.")
        if db.execute("PRAGMA foreign_key_check").fetchone():
            raise ValueError("النسخة تحتوي على بيانات مترابطة غير سليمة.")
        if not db.execute(
            "SELECT 1 FROM users u JOIN roles r ON r.id=u.role_id "
            "WHERE r.name='admin' AND u.is_active=1 LIMIT 1"
        ).fetchone():
            raise ValueError("لا تحتوي النسخة على حساب مدير نشط.")
        metadata = None
        if "local_snapshot_info" in tables:
            metadata = db.execute("SELECT created_at FROM local_snapshot_info LIMIT 1").fetchone()
        return {
            "schema_version": version, "integrity": "ok",
            "backup_date": metadata[0] if metadata else datetime.fromtimestamp(
                path.stat().st_mtime, timezone.utc
            ).isoformat(),
            "date_source": "snapshot" if metadata else "file_modified",
            "warehouses": db.execute("SELECT COUNT(*) FROM warehouses").fetchone()[0],
            "items": db.execute("SELECT COUNT(*) FROM items").fetchone()[0],
        }


def stamp_snapshot(path: Path) -> None:
    with closing(sqlite3.connect(path)) as db:
        db.execute("CREATE TABLE IF NOT EXISTS local_snapshot_info (created_at TEXT NOT NULL)")
        db.execute("DELETE FROM local_snapshot_info")
        db.execute("INSERT INTO local_snapshot_info VALUES (?)", (datetime.now(timezone.utc).isoformat(),))
        db.commit()


def fingerprint(path: Path) -> str:
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def prepare_restore(root: Path, source: Path) -> dict:
    """Stage a private stable snapshot; never restore from a mutable source path."""
    database = root / "warehouse.sqlite3"
    if source.resolve() == database.resolve():
        raise ValueError("اختر ملف نسخة احتياطية، وليس قاعدة البيانات الحالية.")
    info = inspect_database(source)
    stage = root / "restore-staging"
    stage.mkdir(parents=True, exist_ok=True)
    # Expired previews are not backups and can be safely discarded.
    for old in stage.glob("restore-*.sqlite3"):
        if time.time() - old.stat().st_mtime > 3600:
            old.unlink(missing_ok=True)
    token = uuid4().hex
    pending = stage / f"restore-{token}.sqlite3"
    try:
        with closing(readonly_database(source)) as original:
            with closing(sqlite3.connect(pending)) as target:
                original.backup(target)
        verified = inspect_database(pending)
        # A pre-metadata backup's meaningful date is the source file's mtime.
        if verified["date_source"] == "file_modified":
            verified["backup_date"] = info["backup_date"]
        return {
            **verified, "filename": source.name, "size_bytes": pending.stat().st_size,
            "token": token, "sha256": fingerprint(pending),
        }
    except Exception:
        pending.unlink(missing_ok=True)
        raise


def restore_database(root: Path, token: str, sha256: str) -> dict:
    """Called only by a maintenance child after the serving child has exited."""
    if not re.fullmatch(r"[a-f0-9]{32}", token) or not re.fullmatch(r"[a-f0-9]{64}", sha256):
        raise ValueError("طلب الاستعادة غير صالح.")
    pending = root / "restore-staging" / f"restore-{token}.sqlite3"
    if time.time() - pending.stat().st_mtime > 3600 or fingerprint(pending) != sha256:
        raise ValueError("انتهت صلاحية المعاينة أو تغيرت النسخة. أعد اختيارها.")
    inspect_database(pending)
    database = root / "warehouse.sqlite3"
    backups = root / "backups"
    backups.mkdir(parents=True, exist_ok=True)
    safety = backups / f"before-restore-{datetime.now(timezone.utc):%Y%m%dT%H%M%S}-{uuid4().hex}.sqlite3"
    candidate = root / f".restoring-{uuid4().hex}.sqlite3"
    try:
        # Preserve every committed write, including ones made after preview.
        copy_database(str(database), safety)
        stamp_snapshot(safety)
        inspect_database(safety)
        copy_database(str(pending), candidate)
        with closing(sqlite3.connect(candidate)) as db:
            db.execute("DELETE FROM user_sessions")
            db.commit()
            db.execute("PRAGMA journal_mode=DELETE")
        inspect_database(candidate)
        with candidate.open("rb+") as handle:
            os.fsync(handle.fileno())
        # Cleanly checkpoint the old database before touching sidecar files.
        with closing(sqlite3.connect(database, timeout=30)) as db:
            if db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] != 0:
                raise ValueError("قاعدة البيانات ما زالت مستخدمة. أُلغيت الاستعادة.")
            db.execute("PRAGMA journal_mode=DELETE")
        for suffix in ("-wal", "-shm"):
            Path(str(database) + suffix).unlink(missing_ok=True)
        # Both files are on the same volume. A failed replace leaves the old DB.
        os.replace(candidate, database)
        try:
            pending.unlink(missing_ok=True)
        except OSError:
            pass  # Replacement succeeded; expired previews are cleaned later.
        return {"safety_backup": str(safety)}
    finally:
        candidate.unlink(missing_ok=True)


def copy_database(source: str, destination: Path) -> None:
    # The backup API includes committed WAL data; copying the .sqlite3 file
    # directly while the application is running would not.
    with closing(sqlite3.connect(source, timeout=30)) as original:
        with closing(sqlite3.connect(destination)) as snapshot:
            original.backup(snapshot)
            if snapshot.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise RuntimeError("Local snapshot integrity check failed.")


async def create_local_backup(db, user_id: int) -> BackupRecord:
    settings = get_settings()
    if settings.environment != "desktop":
        raise RuntimeError("Local database snapshots are desktop-only.")
    root = Path(settings.backup_directory).resolve()
    root.mkdir(parents=True, exist_ok=True)
    temporary = root / f".pending-{uuid4().hex}.sqlite3"
    destination = temporary
    try:
        # Snapshot before inserting a record: another connection must not wait
        # for this transaction's uncommitted writes.
        await asyncio.to_thread(
            copy_database, make_url(settings.database_url).database, temporary
        )
        await asyncio.to_thread(stamp_snapshot, temporary)
        backup = BackupRecord(
            filename="pending", file_path="pending", size_bytes=0,
            created_by_id=user_id,
        )
        db.add(backup)
        await db.flush()
        # Restoring an older DB can rewind record IDs, but not backup files.
        while (root / f"warehouse-backup-{backup.id:08d}.sqlite3").exists():
            backup.id += 1
        await db.flush()
        destination = root / f"warehouse-backup-{backup.id:08d}.sqlite3"
        temporary.replace(destination)
        backup.filename = destination.name
        backup.file_path = str(destination)
        backup.size_bytes = destination.stat().st_size
        await db.commit()
        return backup
    except Exception:
        await db.rollback()
        temporary.unlink(missing_ok=True)
        destination.unlink(missing_ok=True)
        raise
