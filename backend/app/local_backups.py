"""Online SQLite snapshots for the independently installed desktop only."""
import asyncio
from contextlib import closing
from pathlib import Path
import sqlite3
from uuid import uuid4

from sqlalchemy.engine import make_url

from .config import get_settings
from .models import BackupRecord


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
        backup = BackupRecord(
            filename="pending", file_path="pending", size_bytes=0,
            created_by_id=user_id,
        )
        db.add(backup)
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
