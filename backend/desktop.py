"""Frozen desktop entry point. Never connects to a remote database."""
import asyncio
from contextlib import closing
import json
import logging
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import sys

from backend.app.local_backups import SCHEMA_VERSION


async def initialize_database(password: str | None) -> None:
    from backend.app.config import get_settings
    if password:
        os.environ["ADMIN_INITIAL_PASSWORD"] = password
    else:
        os.environ.pop("ADMIN_INITIAL_PASSWORD", None)
    get_settings.cache_clear()
    from sqlalchemy import text
    from backend.app.db import engine
    from backend.app.models import Base
    from backend.seed import seed

    async with engine.begin() as connection:
        version = (await connection.execute(text("PRAGMA user_version"))).scalar_one()
        if version not in (0, SCHEMA_VERSION):
            raise RuntimeError("Unsupported local database version; do not delete your data.")
        if version == 0:
            if not password or len(password) < 12 or not password.strip():
                raise ValueError("A new local admin password of at least 12 characters is required.")
            await connection.run_sync(Base.metadata.create_all)
    if version == 0:
        os.environ["ADMIN_INITIAL_PASSWORD"] = password
        try:
            await seed()
        finally:
            os.environ.pop("ADMIN_INITIAL_PASSWORD", None)
            get_settings.cache_clear()
        async with engine.begin() as connection:
            await connection.execute(text(f"PRAGMA user_version={SCHEMA_VERSION}"))
    await engine.dispose()


def main() -> None:
    # Bootstrap travels through a private parent/child pipe, not command-line
    # arguments, files, logs, or a public first-user registration endpoint.
    bootstrap = json.loads(sys.stdin.readline())
    root = Path(bootstrap["data_directory"]).resolve()
    root.mkdir(parents=True, exist_ok=True)
    if bootstrap.get("operation") in {"preview_restore", "restore"}:
        from backend.app.local_backups import prepare_restore, restore_database
        try:
            if bootstrap["operation"] == "preview_restore":
                result = prepare_restore(root, Path(bootstrap["source"]))
            else:
                result = restore_database(root, bootstrap["restore_token"], bootstrap["sha256"])
            print(json.dumps({"status": "maintenance_done", "result": result}), flush=True)
        except Exception as error:
            message = str(error) if isinstance(error, ValueError) else "تعذر فحص أو استعادة الملف. احتُفظ ببيانات الجهاز ونسخ الأمان."
            print(json.dumps({"status": "maintenance_error", "message": message}), flush=True)
        return
    database = root / "warehouse.sqlite3"
    initialized = False
    if database.exists():
        with closing(sqlite3.connect(database)) as connection:
            initialized = connection.execute("PRAGMA user_version").fetchone()[0] != 0
    if not initialized and not bootstrap.get("password"):
        print(json.dumps({"status": "setup_required"}), flush=True)
        return

    network_mode = bootstrap.get("network_mode") or "standalone"
    if network_mode not in {"standalone", "lan_server"}:
        raise ValueError("Unsupported network mode.")
    lan_port = bootstrap.get("lan_port", 8080)
    if network_mode == "lan_server":
        if not isinstance(lan_port, int) or isinstance(lan_port, bool) or not (1024 <= lan_port <= 65535):
            print(
                json.dumps({
                    "status": "startup_error",
                    "message": "رقم المنفذ غير صالح. اختر منفذًا بين 1024 و65535.",
                }),
                flush=True,
            )
            return

    token = bootstrap.get("token", "")
    if network_mode == "standalone" and len(token) < 32:
        raise ValueError("Invalid local access capability.")
    secret_file = root / "session.key"
    try:
        with secret_file.open("x", encoding="utf8") as handle:
            handle.write(secrets.token_urlsafe(64))
        secret_file.chmod(0o600)
    except FileExistsError:
        pass
    # Explicit overrides isolate the desktop from inherited Replit credentials.
    os.environ.update(
        DATABASE_URL="sqlite+aiosqlite:///" + database.as_posix(),
        SESSION_SECRET=secret_file.read_text(encoding="utf8"),
        ENVIRONMENT="desktop",
        BACKUP_DIRECTORY=str(root / "backups"),
        CORS_ORIGINS="",
    )
    from backend.app.config import get_settings
    get_settings.cache_clear()
    asyncio.run(initialize_database(bootstrap.pop("password", None)))

    from fastapi import Request
    from fastapi.responses import FileResponse, JSONResponse
    from fastapi.staticfiles import StaticFiles
    import uvicorn
    from backend.app.main import app

    web_root = Path(bootstrap["web_directory"]).resolve()
    if not (web_root / "index.html").is_file():
        raise RuntimeError("Bundled interface is missing.")
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    if network_mode == "lan_server":
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            listener.bind(("0.0.0.0", lan_port))
        except OSError:
            listener.close()
            print(
                json.dumps({
                    "status": "startup_error",
                    "message": f"المنفذ {lan_port} مستخدم حاليًا من برنامج آخر. اختر منفذًا آخر من إعدادات الشبكة.",
                }),
                flush=True,
            )
            return
    else:
        listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    listener.listen(128)
    origin = f"http://127.0.0.1:{port}"

    @app.middleware("http")
    async def local_access(request: Request, call_next):
        if network_mode == "standalone":
            # Prevent DNS rebinding, cross-site form/fetch requests, and unauthorized
            # access from another browser/process which has no launch capability.
            if (
                request.headers.get("host") != f"127.0.0.1:{port}"
                or request.headers.get("origin", origin) != origin
                or not secrets.compare_digest(
                    request.cookies.get("warehouse_local", ""), token
                )
            ):
                return JSONResponse({"detail": "Local application access only"}, status_code=403)
        else:
            # LAN server mode allows other PCs on the local network to connect via IP
            # and authenticate with their normal user credentials, while still blocking
            # cross-origin requests from external websites.
            host = (request.headers.get("host") or "").strip()
            req_origin = request.headers.get("origin")
            if not host or (req_origin and req_origin not in {f"http://{host}", f"https://{host}"}):
                return JSONResponse({"detail": "Cross-origin LAN request rejected"}, status_code=403)
        response = await call_next(request)
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; "
            "frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
        )
        return response

    app.mount("/assets", StaticFiles(directory=web_root / "assets"), name="desktop-assets")

    @app.get("/{relative_path:path}", include_in_schema=False)
    async def interface(relative_path: str):
        if relative_path == "api" or relative_path.startswith("api/"):
            return JSONResponse({"detail": "Not found"}, status_code=404)
        candidate = (web_root / relative_path).resolve()
        if candidate.is_relative_to(web_root) and candidate.is_file():
            return FileResponse(candidate)
        return FileResponse(web_root / "index.html")

    print(json.dumps({"status": "ready", "port": port, "network_mode": network_mode}), flush=True)
    # If Electron dies unexpectedly, the private control pipe closes.
    import threading
    server = uvicorn.Server(uvicorn.Config(
        app, log_level="warning", access_log=False, loop="asyncio", ws="none"
    ))
    def parent_watch():
        sys.stdin.read()
        server.should_exit = True
    threading.Thread(target=parent_watch, daemon=True).start()

    async def serve():
        try:
            await server.serve(sockets=[listener])
        finally:
            from backend.app.db import engine
            await engine.dispose()
    asyncio.run(serve())


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # No bootstrap values, connection strings or passwords in diagnostics.
        logging.error("Local application startup failed.", exc_info=False)
        sys.exit(1)
