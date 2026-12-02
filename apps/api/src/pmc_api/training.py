from __future__ import annotations

from datetime import UTC, date, datetime
from typing import Annotated, Generic, Literal, TypeVar
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator
from sqlalchemy import Select, func, or_, select
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from pmc_api.audit_service import record_training
from pmc_api.auth import Authenticated, require_csrf
from pmc_api.database import get_db
from pmc_api.models import (
    EmployeeProfile,
    TrainingAcknowledgment,
    TrainingAssessment,
    TrainingAssignment,
    TrainingAssignmentStatus,
    TrainingAttendance,
    TrainingCourse,
    TrainingSession,
)
from pmc_api.tenant_access import TenantAccess, require_selected_tenant_access

router = APIRouter(prefix="/training/{tenant_id}", tags=["training"])
DB = Annotated[Session, Depends(get_db)]
Limit = Annotated[int, Query(ge=1, le=100)]
Offset = Annotated[int, Query(ge=0, le=100000)]


class CourseDetails(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
    description: Annotated[str, StringConstraints(strip_whitespace=True, max_length=1200)] = ""

    @field_validator("title", "description")
    @classmethod
    def plain_text(cls, text: str) -> str:
        if any((ord(char) < 32 and char != "\n") or 127 <= ord(char) <= 159 for char in text):
            raise ValueError("use plain text")
        return text


class NewCourse(CourseDetails):
    code: Annotated[str, StringConstraints(pattern=r"^[A-Z0-9][A-Z0-9_-]{0,31}$")]


class Version(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_version: int = Field(strict=True, ge=1, le=2147483647)


class EditCourse(CourseDetails, Version):
    pass


class NewAssignment(BaseModel):
    model_config = ConfigDict(extra="forbid")

    employee_id: UUID
    course_id: UUID
    due_on: date | None = None


class Completion(Version):
    completed_on: date


class CourseView(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    tenant_id: UUID
    code: str
    title: str
    description: str
    status: Literal["active", "archived"]
    row_version: int


class AssignmentView(BaseModel):
    id: UUID
    tenant_id: UUID
    employee_id: UUID
    employee_name: str
    course_id: UUID
    course_code: str
    course_title: str
    status: TrainingAssignmentStatus
    assigned_on: date
    due_on: date | None
    completed_on: date | None
    row_version: int


TrainingItem = TypeVar("TrainingItem", bound=BaseModel)


class TrainingPage(BaseModel, Generic[TrainingItem]):  # noqa: UP046 -- CI scanner syntax.
    items: list[TrainingItem]
    has_more: bool


def training_actor(
    db: Session, auth: Authenticated, tenant_id: UUID, response: Response
) -> TenantAccess:
    actor = require_selected_tenant_access(db, auth, tenant_id)
    if actor.role not in {"owner", "admin"}:
        raise HTTPException(403, "training administration requires owner or admin")
    response.headers["X-Tenant-ID"] = str(tenant_id)
    response.headers["Cache-Control"] = "private, no-store"
    return actor


def check_training_version(current: int, expected: int) -> None:
    if current != expected or current == 2147483647:
        raise HTTPException(409, "training record changed; reload and try again")


# The pinned OpenGrep Python parser supports assignment-style type aliases.
TrainingRecord = (
    TrainingCourse
    | TrainingAssignment
    | TrainingSession
    | TrainingAttendance
    | TrainingAssessment
    | TrainingAcknowledgment
)


def training_audit_state(row: TrainingRecord) -> dict[str, object]:
    if isinstance(row, TrainingAcknowledgment):
        return {
            "assignment_id": str(row.assignment_id),
            "acknowledged_on": row.acknowledged_on.isoformat(),
        }
    if isinstance(row, TrainingAssessment):
        return {"row_version": row.row_version, "assignment_id": str(row.assignment_id)}
    result: dict[str, object] = {"status": row.status, "row_version": row.row_version}
    if isinstance(row, TrainingAssignment):
        result.update(
            course_id=str(row.course_id),
            employee_id=str(row.employee_id),
            due_on=row.due_on.isoformat() if row.due_on else None,
            completed_on=row.completed_on.isoformat() if row.completed_on else None,
        )
    elif isinstance(row, TrainingSession):
        result.update(
            course_id=str(row.course_id),
            starts_at=row.starts_at.isoformat(),
            ends_at=row.ends_at.isoformat(),
        )
    elif isinstance(row, TrainingAttendance):
        result.update(
            session_id=str(row.session_id),
            assignment_id=str(row.assignment_id),
            employee_id=str(row.employee_id),
        )
    return result


def commit_training_change(
    db: Session,
    actor: TenantAccess,
    row: TrainingRecord,
    request: Request,
    action: str,
    before: dict[str, object] | None = None,
) -> None:
    try:
        db.flush()
        record_training(
            db,
            action=action,
            tenant_id=actor.tenant_id,
            actor_user_id=actor.user_id,
            actor_display_name=actor.display_name,
            actor_role=actor.role,
            resource_id=row.id,
            request_id=request.state.request_id,
            old_values=before,
            new_values=training_audit_state(row),
        )
        db.commit()
    except DBAPIError as exc:
        db.rollback()
        args = getattr(exc.orig, "args", ())
        detail = args[0] if args and isinstance(args[0], dict) else {}
        code = getattr(exc.orig, "sqlstate", None) or detail.get("C")
        if code in {"23503", "23505", "23514"}:
            raise HTTPException(409, "training record conflicts with existing data") from exc
        if code == "42501":
            raise HTTPException(403, "training access changed") from exc
        raise


def _course(db: Session, actor: TenantAccess, course_id: UUID, version: int) -> TrainingCourse:
    row = db.scalar(
        select(TrainingCourse)
        .where(TrainingCourse.tenant_id == actor.tenant_id, TrainingCourse.id == course_id)
        .with_for_update()
    )
    if row is None:
        raise HTTPException(404, "course not found")
    check_training_version(row.row_version, version)
    return row


@router.get("/courses")
def courses(
    tenant_id: UUID,
    response: Response,
    db: DB,
    auth: Authenticated,
    search: Annotated[str, Query(max_length=120)] = "",
    include_archived: bool = False,
    limit: Limit = 25,
    offset: Offset = 0,
) -> TrainingPage[CourseView]:
    actor = training_actor(db, auth, tenant_id, response)
    stmt = select(TrainingCourse).where(TrainingCourse.tenant_id == actor.tenant_id)
    if not include_archived:
        stmt = stmt.where(TrainingCourse.status == "active")
    if term := search.strip():
        stmt = stmt.where(
            or_(
                TrainingCourse.title.icontains(term, autoescape=True),
                TrainingCourse.code.icontains(term, autoescape=True),
            )
        )
    rows = db.scalars(
        stmt.order_by(func.lower(TrainingCourse.title), TrainingCourse.id)
        .offset(offset)
        .limit(limit + 1)
    ).all()
    return TrainingPage(
        items=[CourseView.model_validate(row) for row in rows[:limit]], has_more=len(rows) > limit
    )


@router.post("/courses", status_code=201, dependencies=[Depends(require_csrf)])
def create_course(
    tenant_id: UUID,
    body: NewCourse,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> CourseView:
    actor = training_actor(db, auth, tenant_id, response)
    now = datetime.now(UTC)
    row = TrainingCourse(
        id=uuid4(),
        tenant_id=actor.tenant_id,
        code=body.code,
        title=body.title,
        description=body.description,
        status="active",
        row_version=1,
        created_at=now,
        updated_at=now,
    )
    db.add(row)
    commit_training_change(db, actor, row, request, "training_course.created")
    return CourseView.model_validate(row)


@router.patch("/courses/{course_id}", dependencies=[Depends(require_csrf)])
def edit_course(
    tenant_id: UUID,
    course_id: UUID,
    body: EditCourse,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> CourseView:
    actor = training_actor(db, auth, tenant_id, response)
    row = _course(db, actor, course_id, body.expected_version)
    if row.status != "active":
        raise HTTPException(409, "restore the course before editing")
    if (row.title, row.description) != (body.title, body.description):
        before = training_audit_state(row)
        row.title, row.description = body.title, body.description
        row.row_version += 1
        row.updated_at = datetime.now(UTC)
        commit_training_change(db, actor, row, request, "training_course.updated", before)
    return CourseView.model_validate(row)


@router.post("/courses/{course_id}/{command}", dependencies=[Depends(require_csrf)])
def change_course(
    tenant_id: UUID,
    course_id: UUID,
    command: Literal["archive", "restore"],
    body: Version,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> CourseView:
    actor = training_actor(db, auth, tenant_id, response)
    row = _course(db, actor, course_id, body.expected_version)
    target = "archived" if command == "archive" else "active"
    if row.status == target:
        raise HTTPException(409, "course is already in that state")
    before = training_audit_state(row)
    row.status = target
    row.row_version += 1
    row.updated_at = datetime.now(UTC)
    action = "archived" if command == "archive" else "restored"
    commit_training_change(db, actor, row, request, f"training_course.{action}", before)
    return CourseView.model_validate(row)


def _assignment_view(row: TrainingAssignment, employee_name: str) -> AssignmentView:
    return AssignmentView(
        id=row.id,
        tenant_id=row.tenant_id,
        employee_id=row.employee_id,
        employee_name=employee_name,
        course_id=row.course_id,
        course_code=row.course_code,
        course_title=row.course_title,
        status=row.status,
        assigned_on=row.created_at.astimezone(UTC).date(),
        due_on=row.due_on,
        completed_on=row.completed_on,
        row_version=row.row_version,
    )


def _assignments(actor: TenantAccess) -> Select[tuple[TrainingAssignment, str]]:
    return (
        select(TrainingAssignment, EmployeeProfile.full_name)
        .join(
            EmployeeProfile,
            (EmployeeProfile.tenant_id == TrainingAssignment.tenant_id)
            & (EmployeeProfile.id == TrainingAssignment.employee_id),
        )
        .where(TrainingAssignment.tenant_id == actor.tenant_id)
    )


@router.get("/assignments")
def assignments(
    tenant_id: UUID,
    response: Response,
    db: DB,
    auth: Authenticated,
    employee_id: UUID | None = None,
    assignment_id: UUID | None = None,
    status: TrainingAssignmentStatus | None = None,
    limit: Limit = 25,
    offset: Offset = 0,
) -> TrainingPage[AssignmentView]:
    actor = training_actor(db, auth, tenant_id, response)
    stmt = _assignments(actor)
    if employee_id is not None:
        stmt = stmt.where(TrainingAssignment.employee_id == employee_id)
    if assignment_id is not None:
        stmt = stmt.where(TrainingAssignment.id == assignment_id)
    if status is not None:
        stmt = stmt.where(TrainingAssignment.status == status)
    rows = db.execute(
        stmt.order_by(TrainingAssignment.created_at.desc(), TrainingAssignment.id)
        .offset(offset)
        .limit(limit + 1)
    ).all()
    return TrainingPage(
        items=[_assignment_view(row, name) for row, name in rows[:limit]],
        has_more=len(rows) > limit,
    )


@router.post("/assignments", status_code=201, dependencies=[Depends(require_csrf)])
def assign_course(
    tenant_id: UUID,
    body: NewAssignment,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> AssignmentView:
    actor = training_actor(db, auth, tenant_id, response)
    now = datetime.now(UTC)
    if body.due_on is not None and body.due_on < now.date():
        raise HTTPException(422, "due date cannot precede assignment")
    name = db.scalar(
        select(EmployeeProfile.full_name).where(
            EmployeeProfile.tenant_id == actor.tenant_id,
            EmployeeProfile.id == body.employee_id,
            EmployeeProfile.status == "active",
        )
    )
    if name is None:
        raise HTTPException(404, "active employee not found")
    row = TrainingAssignment(
        id=uuid4(),
        tenant_id=actor.tenant_id,
        course_id=body.course_id,
        employee_id=body.employee_id,
        status="assigned",
        due_on=body.due_on,
        row_version=1,
        created_at=now,
        updated_at=now,
    )
    db.add(row)
    commit_training_change(db, actor, row, request, "training_assignment.created")
    return _assignment_view(row, name)


def _finish(
    db: Session,
    actor: TenantAccess,
    assignment_id: UUID,
    version: int,
    request: Request,
    completed_on: date | None = None,
) -> AssignmentView:
    entry = db.execute(
        _assignments(actor)
        .where(TrainingAssignment.id == assignment_id)
        .with_for_update(of=TrainingAssignment)
    ).one_or_none()
    if entry is None:
        raise HTTPException(404, "training assignment not found")
    row, name = entry
    check_training_version(row.row_version, version)
    if row.status != "assigned":
        raise HTTPException(409, "training assignment is already closed")
    now = datetime.now(UTC)
    assigned_on = row.created_at.astimezone(UTC).date()
    if completed_on is not None and not assigned_on <= completed_on <= now.date():
        raise HTTPException(422, "completion date must be between assignment and today")
    before = training_audit_state(row)
    row.status = "completed" if completed_on is not None else "cancelled"
    row.completed_on = completed_on
    row.row_version += 1
    row.updated_at = now
    commit_training_change(db, actor, row, request, f"training_assignment.{row.status}", before)
    return _assignment_view(row, name)


@router.post("/assignments/{assignment_id}/complete", dependencies=[Depends(require_csrf)])
def complete(
    tenant_id: UUID,
    assignment_id: UUID,
    body: Completion,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> AssignmentView:
    actor = training_actor(db, auth, tenant_id, response)
    return _finish(db, actor, assignment_id, body.expected_version, request, body.completed_on)


@router.post("/assignments/{assignment_id}/cancel", dependencies=[Depends(require_csrf)])
def cancel(
    tenant_id: UUID,
    assignment_id: UUID,
    body: Version,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> AssignmentView:
    actor = training_actor(db, auth, tenant_id, response)
    return _finish(db, actor, assignment_id, body.expected_version, request)
