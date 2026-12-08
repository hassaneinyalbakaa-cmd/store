from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from ..audit import add_audit_log
from ..db import get_db
from ..dependencies import require_permission
from ..models import (
    AuditLog,
    BackupRecord,
    IssueRequest,
    IssueVoucher,
    Role,
    StockTransfer,
    Stocktake,
    User,
)
from ..schemas import MessageResponse, User as UserSchema
from ..schemas import UserInput, UserUpdate
from ..security import hash_password
from ..serializers import to_user

router = APIRouter(prefix="/users", tags=["users"])


async def find_user(db: AsyncSession, user_id: int) -> User | None:
    result = await db.execute(
        select(User)
        .options(selectinload(User.role))
        .where(User.id == user_id)
    )
    return result.scalar_one_or_none()


async def ensure_role(db: AsyncSession, role_id: int) -> Role:
    role = await db.get(Role, role_id)
    if not role:
        raise HTTPException(status_code=400, detail="الدور المحدد غير موجود")
    return role


@router.get("", response_model=list[UserSchema])
async def list_users(
    _: User = Depends(require_permission("users:read")),
    db: AsyncSession = Depends(get_db),
) -> list[UserSchema]:
    result = await db.execute(
        select(User).options(selectinload(User.role)).order_by(User.id)
    )
    return [to_user(user) for user in result.scalars().all()]


@router.post("", response_model=UserSchema, status_code=status.HTTP_201_CREATED)
async def create_user(
    payload: UserInput,
    _: User = Depends(require_permission("users:write")),
    db: AsyncSession = Depends(get_db),
) -> UserSchema:
    await ensure_role(db, payload.role_id)
    user = User(
        username=payload.username.strip().lower(),
        display_name=payload.display_name.strip(),
        password_hash=hash_password(payload.password),
        role_id=payload.role_id,
        is_active=payload.is_active,
    )
    db.add(user)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(status_code=400, detail="اسم المستخدم مستخدم مسبقًا")
    saved = await find_user(db, user.id)
    return to_user(saved)


@router.patch("/{user_id}", response_model=UserSchema)
async def update_user(
    user_id: int,
    payload: UserUpdate,
    _: User = Depends(require_permission("users:write")),
    db: AsyncSession = Depends(get_db),
) -> UserSchema:
    user = await find_user(db, user_id)
    if not user:
        raise HTTPException(status_code=404, detail="المستخدم غير موجود")
    if payload.role_id is not None:
        await ensure_role(db, payload.role_id)
        user.role_id = payload.role_id
    if payload.password is not None:
        user.password_hash = hash_password(payload.password)
    if payload.display_name is not None:
        user.display_name = payload.display_name.strip()
    if payload.is_active is not None:
        user.is_active = payload.is_active
    await db.commit()
    saved = await find_user(db, user.id)
    return to_user(saved)


async def has_linked_records(db: AsyncSession, user_id: int) -> bool:
    checks = [
        select(func.count(IssueRequest.id)).where(IssueRequest.created_by_id == user_id),
        select(func.count(IssueVoucher.id)).where(IssueVoucher.issued_by_id == user_id),
        select(func.count(StockTransfer.id)).where(
            (StockTransfer.created_by_id == user_id)
            | (StockTransfer.received_by_id == user_id)
            | (StockTransfer.completed_by_id == user_id)
        ),
        select(func.count(Stocktake.id)).where(
            (Stocktake.created_by_id == user_id) | (Stocktake.completed_by_id == user_id)
        ),
        select(func.count(BackupRecord.id)).where(BackupRecord.created_by_id == user_id),
    ]
    for query in checks:
        count = (await db.execute(query)).scalar_one()
        if count > 0:
            return True
    return False


@router.delete("/{user_id}", response_model=MessageResponse)
async def delete_user(
    user_id: int,
    actor: User = Depends(require_permission("users:write")),
    db: AsyncSession = Depends(get_db),
) -> MessageResponse:
    user = await find_user(db, user_id)
    if not user:
        raise HTTPException(status_code=404, detail="المستخدم غير موجود")
    if user.id == actor.id:
        raise HTTPException(
            status_code=400,
            detail="لا يمكنك حذف حسابك الحالي أثناء تسجيل الدخول",
        )
    if user.role and user.role.name == "admin" and user.is_active:
        other_active_admins = (
            await db.execute(
                select(func.count(User.id))
                .join(Role, User.role_id == Role.id)
                .where(Role.name == "admin", User.is_active.is_(True), User.id != user.id)
            )
        ).scalar_one()
        if other_active_admins == 0:
            raise HTTPException(
                status_code=400,
                detail="لا يمكن حذف آخر مسؤول نظام نشط في البرنامج",
            )
    if await has_linked_records(db, user.id):
        raise HTTPException(
            status_code=409,
            detail="لا يمكن حذف هذا الحساب لارتباطه بسجلات عمليات مخزنية أو نسخ احتياطية؛ يمكنك إيقاف تفعيل الحساب بدلاً من حذفه.",
        )

    deleted_username = user.username
    deleted_display_name = user.display_name
    await db.execute(
        update(AuditLog).where(AuditLog.user_id == user.id).values(user_id=None)
    )
    await db.delete(user)
    add_audit_log(
        db,
        user=actor,
        action="user_deleted",
        details=f"تم حذف الحساب {deleted_display_name} (@{deleted_username})",
    )
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(
            status_code=409,
            detail="لا يمكن حذف هذا الحساب لارتباطه بسجلات موجودة في النظام؛ يمكنك إيقاف تفعيل الحساب بدلاً من حذفه.",
        )
    return MessageResponse(message="تم حذف الحساب بنجاح")
