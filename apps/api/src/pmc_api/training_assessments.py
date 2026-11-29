from __future__ import annotations

from datetime import UTC, date, datetime
from typing import Annotated, Self
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)
from sqlalchemy import func, or_, select, text
from sqlalchemy.orm import Session

from pmc_api.auth import Authenticated, require_csrf
from pmc_api.models import (
    EmployeeProfile,
    QMSDocument,
    QMSDocumentRevision,
    TrainingAssessment,
    TrainingAssessmentMethod,
    TrainingAssessmentOutcome,
    TrainingAssignment,
)
from pmc_api.tenant_access import TenantAccess
from pmc_api.training import DB, Limit, Offset, TrainingPage, commit_training_change, training_actor

router = APIRouter(
    prefix="/training/{tenant_id}/assignments/{assignment_id}/assessments",
    tags=["training"],
)


class NewAssessment(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_version: int = Field(strict=True, ge=0, lt=2147483647)
    assessed_on: date
    valid_until: date | None = None
    outcome: TrainingAssessmentOutcome
    method: TrainingAssessmentMethod
    findings: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1500)
    ]
    document_id: UUID
    revision_id: UUID

    @field_validator("findings", mode="before")
    @classmethod
    def normalize_lines(cls, value: object) -> object:
        return value.replace("\r\n", "\n") if isinstance(value, str) else value

    @model_validator(mode="after")
    def validate_assessment(self) -> Self:
        if self.valid_until is not None and (
            self.outcome != "competent" or self.valid_until < self.assessed_on
        ):
            raise ValueError("validity applies to a competent result and cannot precede assessment")
        if any(
            (ord(char) < 32 and char != "\n") or 127 <= ord(char) <= 159 for char in self.findings
        ):
            raise ValueError("findings must use plain text")
        return self


class AssessmentView(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    tenant_id: UUID
    assignment_id: UUID
    row_version: int
    assessed_on: date
    valid_until: date | None
    outcome: TrainingAssessmentOutcome
    method: TrainingAssessmentMethod
    findings: str
    assessor_name: str
    document_id: UUID
    revision_id: UUID
    document_code: str
    document_title: str
    document_revision: str
    file_sha256: str
    created_at: datetime


class AssessmentHistory(TrainingPage[AssessmentView]):
    can_record: bool
    current_version: int | None


class EvidenceOption(BaseModel):
    id: UUID
    tenant_id: UUID
    document_id: UUID
    code: str
    title: str
    revision: str


def training_assignment_scope(
    db: Session, actor: TenantAccess, assignment_id: UUID
) -> tuple[TrainingAssignment, UUID, str]:
    row = db.execute(
        select(TrainingAssignment, EmployeeProfile.unit_id, EmployeeProfile.status)
        .join(
            EmployeeProfile,
            (EmployeeProfile.tenant_id == TrainingAssignment.tenant_id)
            & (EmployeeProfile.id == TrainingAssignment.employee_id),
        )
        .where(
            TrainingAssignment.tenant_id == actor.tenant_id, TrainingAssignment.id == assignment_id
        )
    ).one_or_none()
    if row is None:
        raise HTTPException(404, "training assignment not found")
    assignment, unit, employee_status = row
    return assignment, unit, employee_status


def may_read_training_documents(db: Session, unit: UUID) -> bool:
    return bool(
        db.scalar(text("SELECT public.qms_has_capability('documents.read', :unit)"), {"unit": unit})
    )


def _require_new_assessment(
    db: Session, assignment: TrainingAssignment, unit: UUID, employee_status: str
) -> date:
    if not may_read_training_documents(db, unit):
        raise HTTPException(403, "document read authority required in the employee unit")
    if (
        assignment.completed_on is None
        or assignment.status != "completed"
        or employee_status != "active"
    ):
        raise HTTPException(409, "assessment requires an active employee and completed training")
    return assignment.completed_on


@router.get("")
def history(
    tenant_id: UUID,
    assignment_id: UUID,
    response: Response,
    db: DB,
    auth: Authenticated,
    limit: Limit = 25,
    offset: Offset = 0,
) -> AssessmentHistory:
    actor = training_actor(db, auth, tenant_id, response)
    assignment, unit, employee_status = training_assignment_scope(db, actor, assignment_id)
    query = select(TrainingAssessment).where(
        TrainingAssessment.tenant_id == actor.tenant_id,
        TrainingAssessment.assignment_id == assignment_id,
    )
    permitted = (
        assignment.status == "completed"
        and employee_status == "active"
        and may_read_training_documents(db, unit)
    )
    version = None
    if permitted:
        version = db.scalar(
            select(func.coalesce(func.max(TrainingAssessment.row_version), 0)).where(
                TrainingAssessment.tenant_id == actor.tenant_id,
                TrainingAssessment.assignment_id == assignment_id,
                TrainingAssessment.unit_id == unit,
            )
        )
    rows = db.scalars(
        query.order_by(TrainingAssessment.created_at.desc(), TrainingAssessment.id)
        .offset(offset)
        .limit(limit + 1)
    ).all()
    return AssessmentHistory(
        items=[AssessmentView.model_validate(row) for row in rows[:limit]],
        has_more=len(rows) > limit,
        can_record=permitted,
        current_version=version,
    )


@router.get("/evidence")
def evidence(
    tenant_id: UUID,
    assignment_id: UUID,
    response: Response,
    db: DB,
    auth: Authenticated,
    search: Annotated[str, Query(max_length=120)] = "",
    limit: Limit = 25,
    offset: Offset = 0,
) -> TrainingPage[EvidenceOption]:
    actor = training_actor(db, auth, tenant_id, response)
    assignment, unit, employee_status = training_assignment_scope(db, actor, assignment_id)
    _require_new_assessment(db, assignment, unit, employee_status)
    return released_training_evidence(db, actor, unit, search, limit, offset)


def released_training_evidence(
    db: Session,
    actor: TenantAccess,
    unit: UUID,
    search: str,
    limit: int,
    offset: int,
) -> TrainingPage[EvidenceOption]:
    query = (
        select(
            QMSDocumentRevision.id,
            QMSDocument.id,
            QMSDocument.code,
            QMSDocument.title,
            QMSDocumentRevision.revision,
        )
        .join(
            QMSDocumentRevision,
            (QMSDocumentRevision.tenant_id == QMSDocument.tenant_id)
            & (QMSDocumentRevision.document_id == QMSDocument.id)
            & (QMSDocumentRevision.id == QMSDocument.current_revision_id),
        )
        .where(
            QMSDocument.tenant_id == actor.tenant_id,
            QMSDocument.unit_id == unit,
            QMSDocument.status == "active",
            QMSDocumentRevision.status == "active",
            QMSDocumentRevision.file_state == "clean",
            QMSDocumentRevision.file_media_type == "application/pdf",
            QMSDocumentRevision.file_sha256.is_not(None),
            QMSDocumentRevision.file_object_key.is_not(None),
            QMSDocumentRevision.effective_date <= datetime.now(UTC).date(),
        )
    )
    if term := search.strip():
        query = query.where(
            or_(
                QMSDocument.code.icontains(term, autoescape=True),
                QMSDocument.title.icontains(term, autoescape=True),
            )
        )
    rows = db.execute(
        query.order_by(QMSDocument.code, QMSDocument.id).offset(offset).limit(limit + 1)
    ).all()
    return TrainingPage(
        items=[
            EvidenceOption(
                id=revision_id,
                tenant_id=actor.tenant_id,
                document_id=document_id,
                code=code,
                title=title,
                revision=revision,
            )
            for revision_id, document_id, code, title, revision in rows[:limit]
        ],
        has_more=len(rows) > limit,
    )


@router.post("", status_code=201, dependencies=[Depends(require_csrf)])
def record(
    tenant_id: UUID,
    assignment_id: UUID,
    body: NewAssessment,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> AssessmentView:
    actor = training_actor(db, auth, tenant_id, response)
    assignment, unit, employee_status = training_assignment_scope(db, actor, assignment_id)
    completion = _require_new_assessment(db, assignment, unit, employee_status)
    if not completion <= body.assessed_on <= datetime.now(UTC).date():
        raise HTTPException(422, "assessment date must be between completion and today")
    row = TrainingAssessment(
        id=uuid4(),
        tenant_id=actor.tenant_id,
        assignment_id=assignment.id,
        unit_id=unit,
        row_version=body.expected_version + 1,
        assessed_on=body.assessed_on,
        valid_until=body.valid_until,
        outcome=body.outcome,
        method=body.method,
        findings=body.findings,
        document_id=body.document_id,
        revision_id=body.revision_id,
    )
    db.add(row)
    commit_training_change(db, actor, row, request, "training_assessment.recorded")
    return AssessmentView.model_validate(row)
