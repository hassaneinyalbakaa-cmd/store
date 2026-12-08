"""Tests for logout and admin user deletion lifecycle."""
from datetime import date
import unittest

from fastapi import HTTPException, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from backend.app.models import (
    AuditLog,
    Base,
    Department,
    IssueRequest,
    Item,
    Role,
    User,
    Warehouse,
)
from backend.app.routes.auth import login, logout
from backend.app.routes.users import delete_user
from backend.app.schemas import LoginInput
from backend.app.security import hash_password


class AccountLifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        async with self.engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        self.session_factory = async_sessionmaker(self.engine, expire_on_commit=False)

        async with self.session_factory() as db:
            admin_role = Role(name="admin", display_name="مدير النظام")
            staff_role = Role(name="department_staff", display_name="موظف القسم")
            db.add_all([admin_role, staff_role])
            await db.flush()

            admin = User(
                username="admin",
                display_name="المسؤول الرئيسي",
                password_hash=hash_password("StrongAdminPass123!"),
                role_id=admin_role.id,
                is_active=True,
            )
            staff = User(
                username="staff1",
                display_name="موظف تجريبي",
                password_hash=hash_password("StaffPass123!"),
                role_id=staff_role.id,
                is_active=True,
            )
            db.add_all([admin, staff])
            await db.commit()
            self.admin_id = admin.id
            self.staff_id = staff.id
            self.admin_role_id = admin_role.id

    async def asyncTearDown(self):
        await self.engine.dispose()

    async def test_logout_deletes_session_and_records_audit_log(self):
        async with self.session_factory() as db:
            login_resp = Response()
            await login(
                LoginInput(username="admin", password="StrongAdminPass123!"),
                login_resp,
                db,
            )
            set_cookie = login_resp.headers.get("set-cookie", "")
            token = set_cookie.split("=", 1)[1].split(";", 1)[0]

            logout_resp = Response()
            result = await logout(logout_resp, db, session_token=token)
            self.assertEqual(result.message, "تم تسجيل الخروج بنجاح")
            self.assertIn("Max-Age=0", logout_resp.headers.get("set-cookie", ""))

            logs = (
                await db.execute(select(AuditLog).where(AuditLog.action == "logout"))
            ).scalars().all()
            self.assertEqual(len(logs), 1)
            self.assertEqual(logs[0].username, "admin")

    async def test_admin_can_delete_unused_account_preserving_audit_logs(self):
        async with self.session_factory() as db:
            login_resp = Response()
            await login(
                LoginInput(username="staff1", password="StaffPass123!"),
                login_resp,
                db,
            )
            admin = await db.get(User, self.admin_id)
            result = await delete_user(self.staff_id, actor=admin, db=db)
            self.assertEqual(result.message, "تم حذف الحساب بنجاح")

            deleted = await db.get(User, self.staff_id)
            self.assertIsNone(deleted)

            staff_logs = (
                await db.execute(select(AuditLog).where(AuditLog.username == "staff1"))
            ).scalars().all()
            self.assertEqual(len(staff_logs), 1)
            self.assertIsNone(staff_logs[0].user_id)

            deletion_logs = (
                await db.execute(
                    select(AuditLog).where(AuditLog.action == "user_deleted")
                )
            ).scalars().all()
            self.assertEqual(len(deletion_logs), 1)
            self.assertIn("staff1", deletion_logs[0].details)

    async def test_cannot_delete_self(self):
        async with self.session_factory() as db:
            admin = await db.get(User, self.admin_id)
            with self.assertRaises(HTTPException) as ctx:
                await delete_user(self.admin_id, actor=admin, db=db)
            self.assertEqual(ctx.exception.status_code, 400)

    async def test_cannot_delete_user_with_linked_operations(self):
        async with self.session_factory() as db:
            warehouse = Warehouse(name="رئيسي", code="WH-1")
            department = Department(name="تقنية", code="DEP-1")
            db.add_all([warehouse, department])
            await db.flush()
            item = Item(
                code="IT-1",
                name="ورق",
                unit="رزمة",
                warehouse_id=warehouse.id,
            )
            db.add(item)
            await db.flush()
            req = IssueRequest(
                request_number="REQ-001",
                department_id=department.id,
                request_date=date(2026, 1, 1),
                reason="تشغيل",
                item_id=item.id,
                quantity=2,
                created_by_id=self.staff_id,
            )
            db.add(req)
            await db.commit()

            admin = await db.get(User, self.admin_id)
            with self.assertRaises(HTTPException) as ctx:
                await delete_user(self.staff_id, actor=admin, db=db)
            self.assertEqual(ctx.exception.status_code, 409)
