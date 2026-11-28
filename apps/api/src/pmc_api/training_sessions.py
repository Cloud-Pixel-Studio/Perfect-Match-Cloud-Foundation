from __future__ import annotations

from datetime import UTC, datetime
from typing import Annotated, Literal, Self
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import AwareDatetime, BaseModel, ConfigDict, StringConstraints, model_validator
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from pmc_api.auth import Authenticated, require_csrf
from pmc_api.models import (
    EmployeeProfile,
    TrainingAssignment,
    TrainingAttendance,
    TrainingAttendanceStatus,
    TrainingSession,
    TrainingSessionStatus,
)
from pmc_api.tenant_access import TenantAccess
from pmc_api.training import (
    DB,
    Limit,
    Offset,
    TrainingPage,
    Version,
    check_training_version,
    commit_training_change,
    training_actor,
    training_audit_state,
)

router = APIRouter(prefix="/training/{tenant_id}/sessions", tags=["training"])


class Schedule(BaseModel):
    model_config = ConfigDict(extra="forbid")

    starts_at: AwareDatetime
    ends_at: AwareDatetime
    location: Annotated[str, StringConstraints(strip_whitespace=True, max_length=160)] = ""

    @model_validator(mode="after")
    def validate_schedule(self) -> Self:
        if self.ends_at <= self.starts_at:
            raise ValueError("session end must be after its start")
        if any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in self.location):
            raise ValueError("use a single-line location")
        return self


class NewSession(Schedule):
    course_id: UUID


class Reschedule(Schedule, Version):
    pass


class Enrollment(BaseModel):
    model_config = ConfigDict(extra="forbid")

    assignment_id: UUID


class AttendanceUpdate(Version):
    status: Literal["present", "absent", "excused"]


class SessionView(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    tenant_id: UUID
    course_id: UUID
    course_code: str
    course_title: str
    starts_at: AwareDatetime
    ends_at: AwareDatetime
    location: str
    status: TrainingSessionStatus
    row_version: int


class AttendanceView(BaseModel):
    id: UUID
    tenant_id: UUID
    employee_name: str
    status: TrainingAttendanceStatus
    row_version: int


class Roster(TrainingPage[AttendanceView]):
    pending_count: int
    total: int


class Candidate(BaseModel):
    id: UUID
    tenant_id: UUID
    employee_name: str
    job_title: str


def _session(
    db: Session, actor: TenantAccess, session_id: UUID, *, lock: bool = False
) -> TrainingSession:
    query = select(TrainingSession).where(
        TrainingSession.tenant_id == actor.tenant_id, TrainingSession.id == session_id
    )
    row = db.scalar(query.with_for_update() if lock else query)
    if row is None:
        raise HTTPException(404, "training session not found")
    return row


def _scheduled(row: TrainingSession) -> None:
    if row.status != "scheduled":
        raise HTTPException(409, "training session is closed or cancelled")


def _attendance_view(row: TrainingAttendance, name: str) -> AttendanceView:
    return AttendanceView(
        id=row.id,
        tenant_id=row.tenant_id,
        employee_name=name,
        status=row.status,
        row_version=row.row_version,
    )


@router.get("")
def sessions(
    tenant_id: UUID,
    response: Response,
    db: DB,
    auth: Authenticated,
    status: TrainingSessionStatus | None = None,
    limit: Limit = 25,
    offset: Offset = 0,
) -> TrainingPage[SessionView]:
    actor = training_actor(db, auth, tenant_id, response)
    query = select(TrainingSession).where(TrainingSession.tenant_id == actor.tenant_id)
    if status is not None:
        query = query.where(TrainingSession.status == status)
    rows = db.scalars(
        query.order_by(TrainingSession.starts_at.desc(), TrainingSession.id)
        .offset(offset)
        .limit(limit + 1)
    ).all()
    return TrainingPage(
        items=[SessionView.model_validate(row) for row in rows[:limit]], has_more=len(rows) > limit
    )


@router.post("", status_code=201, dependencies=[Depends(require_csrf)])
def schedule(
    tenant_id: UUID,
    body: NewSession,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> SessionView:
    actor = training_actor(db, auth, tenant_id, response)
    now = datetime.now(UTC)
    row = TrainingSession(
        id=uuid4(),
        tenant_id=actor.tenant_id,
        course_id=body.course_id,
        status="scheduled",
        starts_at=body.starts_at.astimezone(UTC),
        ends_at=body.ends_at.astimezone(UTC),
        location=body.location,
        row_version=1,
        created_at=now,
        updated_at=now,
    )
    db.add(row)
    commit_training_change(db, actor, row, request, "training_session.created")
    return SessionView.model_validate(row)


@router.patch("/{session_id}", dependencies=[Depends(require_csrf)])
def reschedule(
    tenant_id: UUID,
    session_id: UUID,
    body: Reschedule,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> SessionView:
    actor = training_actor(db, auth, tenant_id, response)
    row = _session(db, actor, session_id, lock=True)
    _scheduled(row)
    check_training_version(row.row_version, body.expected_version)
    values = (body.starts_at.astimezone(UTC), body.ends_at.astimezone(UTC), body.location)
    if values != (row.starts_at, row.ends_at, row.location):
        before = training_audit_state(row)
        row.starts_at, row.ends_at, row.location = values
        row.row_version += 1
        row.updated_at = datetime.now(UTC)
        commit_training_change(db, actor, row, request, "training_session.rescheduled", before)
    return SessionView.model_validate(row)


@router.get("/{session_id}/candidates")
def candidates(
    tenant_id: UUID,
    session_id: UUID,
    response: Response,
    db: DB,
    auth: Authenticated,
    search: Annotated[str, Query(max_length=120)] = "",
    limit: Limit = 25,
    offset: Offset = 0,
) -> TrainingPage[Candidate]:
    actor = training_actor(db, auth, tenant_id, response)
    session = _session(db, actor, session_id)
    _scheduled(session)
    enrolled = (
        select(TrainingAttendance.id)
        .where(
            TrainingAttendance.tenant_id == actor.tenant_id,
            TrainingAttendance.session_id == session_id,
            TrainingAttendance.employee_id == EmployeeProfile.id,
        )
        .exists()
    )
    query = (
        select(TrainingAssignment.id, EmployeeProfile.full_name, EmployeeProfile.job_title)
        .join(
            EmployeeProfile,
            (EmployeeProfile.id == TrainingAssignment.employee_id)
            & (EmployeeProfile.tenant_id == TrainingAssignment.tenant_id),
        )
        .where(
            TrainingAssignment.tenant_id == actor.tenant_id,
            TrainingAssignment.course_id == session.course_id,
            TrainingAssignment.status == "assigned",
            EmployeeProfile.status == "active",
            ~enrolled,
        )
    )
    if term := search.strip():
        query = query.where(EmployeeProfile.full_name.icontains(term, autoescape=True))
    rows = db.execute(
        query.order_by(func.lower(EmployeeProfile.full_name), TrainingAssignment.id)
        .offset(offset)
        .limit(limit + 1)
    ).all()
    return TrainingPage(
        items=[
            Candidate(id=id_, tenant_id=actor.tenant_id, employee_name=name, job_title=title)
            for id_, name, title in rows[:limit]
        ],
        has_more=len(rows) > limit,
    )


@router.get("/{session_id}/attendance")
def roster(
    tenant_id: UUID,
    session_id: UUID,
    response: Response,
    db: DB,
    auth: Authenticated,
    limit: Limit = 25,
    offset: Offset = 0,
) -> Roster:
    actor = training_actor(db, auth, tenant_id, response)
    _session(db, actor, session_id)
    filters = (
        TrainingAttendance.tenant_id == actor.tenant_id,
        TrainingAttendance.session_id == session_id,
    )
    rows = db.execute(
        select(TrainingAttendance, EmployeeProfile.full_name)
        .join(
            EmployeeProfile,
            (EmployeeProfile.id == TrainingAttendance.employee_id)
            & (EmployeeProfile.tenant_id == TrainingAttendance.tenant_id),
        )
        .where(*filters)
        .order_by(func.lower(EmployeeProfile.full_name), TrainingAttendance.id)
        .offset(offset)
        .limit(limit + 1)
    ).all()
    totals = db.execute(
        select(func.count(), func.count().filter(TrainingAttendance.status == "pending"))
        .select_from(TrainingAttendance)
        .where(*filters)
    ).one()
    return Roster(
        items=[_attendance_view(row, name) for row, name in rows[:limit]],
        has_more=len(rows) > limit,
        pending_count=totals[1],
        total=totals[0],
    )


@router.post("/{session_id}/attendance", status_code=201, dependencies=[Depends(require_csrf)])
def enroll(
    tenant_id: UUID,
    session_id: UUID,
    body: Enrollment,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> AttendanceView:
    actor = training_actor(db, auth, tenant_id, response)
    session = _session(db, actor, session_id, lock=True)
    _scheduled(session)
    name = db.scalar(
        select(EmployeeProfile.full_name)
        .join(
            TrainingAssignment,
            (TrainingAssignment.employee_id == EmployeeProfile.id)
            & (TrainingAssignment.tenant_id == EmployeeProfile.tenant_id),
        )
        .where(
            TrainingAssignment.id == body.assignment_id,
            TrainingAssignment.tenant_id == actor.tenant_id,
        )
    )
    if name is None:
        raise HTTPException(404, "training assignment not found")
    now = datetime.now(UTC)
    row = TrainingAttendance(
        id=uuid4(),
        tenant_id=actor.tenant_id,
        session_id=session_id,
        assignment_id=body.assignment_id,
        status="pending",
        row_version=1,
        created_at=now,
        updated_at=now,
    )
    db.add(row)
    commit_training_change(db, actor, row, request, "training_attendance.enrolled")
    return _attendance_view(row, name)


@router.patch("/{session_id}/attendance/{attendance_id}", dependencies=[Depends(require_csrf)])
def record_attendance(
    tenant_id: UUID,
    session_id: UUID,
    attendance_id: UUID,
    body: AttendanceUpdate,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> AttendanceView:
    actor = training_actor(db, auth, tenant_id, response)
    session = _session(db, actor, session_id, lock=True)
    _scheduled(session)
    entry = db.execute(
        select(TrainingAttendance, EmployeeProfile.full_name)
        .join(
            EmployeeProfile,
            (EmployeeProfile.id == TrainingAttendance.employee_id)
            & (EmployeeProfile.tenant_id == TrainingAttendance.tenant_id),
        )
        .where(
            TrainingAttendance.id == attendance_id,
            TrainingAttendance.tenant_id == actor.tenant_id,
            TrainingAttendance.session_id == session_id,
        )
        .with_for_update(of=TrainingAttendance)
    ).one_or_none()
    if entry is None:
        raise HTTPException(404, "attendance record not found")
    row, name = entry
    check_training_version(row.row_version, body.expected_version)
    now = datetime.now(UTC)
    if now < session.starts_at:
        raise HTTPException(409, "session has not started")
    if row.status != body.status:
        before = training_audit_state(row)
        row.status = body.status
        row.row_version += 1
        row.updated_at = now
        commit_training_change(db, actor, row, request, "training_attendance.recorded", before)
    return _attendance_view(row, name)


@router.post("/{session_id}/{command}", dependencies=[Depends(require_csrf)])
def finish(
    tenant_id: UUID,
    session_id: UUID,
    command: Literal["close", "cancel"],
    body: Version,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> SessionView:
    actor = training_actor(db, auth, tenant_id, response)
    row = _session(db, actor, session_id, lock=True)
    _scheduled(row)
    check_training_version(row.row_version, body.expected_version)
    before = training_audit_state(row)
    row.status = "closed" if command == "close" else "cancelled"
    row.row_version += 1
    row.updated_at = datetime.now(UTC)
    commit_training_change(db, actor, row, request, f"training_session.{row.status}", before)
    return SessionView.model_validate(row)
