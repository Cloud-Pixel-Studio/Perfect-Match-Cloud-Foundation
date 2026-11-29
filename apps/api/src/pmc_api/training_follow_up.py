from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select, text
from sqlalchemy.orm import Session

from pmc_api.auth import Authenticated, require_csrf
from pmc_api.models import (
    TrainingAcknowledgment,
    TrainingAcknowledgmentEvidence,
    TrainingAssignment,
)
from pmc_api.tenant_access import TenantAccess
from pmc_api.training import (
    DB,
    Limit,
    Offset,
    TrainingPage,
    commit_training_change,
    training_actor,
)
from pmc_api.training_assessments import (
    EvidenceOption,
    may_read_training_documents,
    released_training_evidence,
    training_assignment_scope,
)

router = APIRouter(prefix="/training/{tenant_id}", tags=["training"])
FollowUpKind = Literal["assignments", "competence", "acknowledgments"]
FollowUpStatus = Literal["overdue", "due_today", "upcoming", "pending"]


class FollowUpItem(BaseModel):
    id: UUID
    tenant_id: UUID
    assignment_id: UUID
    employee_name: str
    course_title: str
    target_date: date
    status: FollowUpStatus


class AcknowledgmentInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    acknowledged_on: date
    document_id: UUID
    revision_id: UUID


class ProofView(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    document_id: UUID
    revision_id: UUID
    document_code: str
    document_title: str
    document_revision: str
    file_sha256: str


class AcknowledgmentView(BaseModel):
    id: UUID
    tenant_id: UUID
    assignment_id: UUID
    acknowledged_on: date
    recorded_by_name: str
    evidence: ProofView | None


class AcknowledgmentState(BaseModel):
    tenant_id: UUID
    assignment_id: UUID
    can_record: bool
    receipt: AcknowledgmentView | None


def _can_record(
    db: Session, assignment: TrainingAssignment, unit_id: UUID, employee_status: str
) -> bool:
    return (
        employee_status == "active"
        and assignment.status in ("assigned", "completed")
        and may_read_training_documents(db, unit_id)
    )


def _require_receipt_authority(
    db: Session, assignment: TrainingAssignment, unit_id: UUID, employee_status: str
) -> None:
    if not _can_record(db, assignment, unit_id, employee_status):
        raise HTTPException(403, "acknowledgment requires an active employee and document access")


def _receipt(db: Session, actor: TenantAccess, assignment_id: UUID) -> AcknowledgmentView | None:
    row = db.execute(
        select(TrainingAcknowledgment, TrainingAcknowledgmentEvidence)
        .outerjoin(
            TrainingAcknowledgmentEvidence,
            (TrainingAcknowledgmentEvidence.id == TrainingAcknowledgment.id)
            & (TrainingAcknowledgmentEvidence.tenant_id == TrainingAcknowledgment.tenant_id),
        )
        .where(
            TrainingAcknowledgment.tenant_id == actor.tenant_id,
            TrainingAcknowledgment.assignment_id == assignment_id,
        )
    ).one_or_none()
    if row is None:
        return None
    return _receipt_view(*row)


def _receipt_view(
    row: TrainingAcknowledgment, proof: TrainingAcknowledgmentEvidence | None
) -> AcknowledgmentView:
    return AcknowledgmentView(
        id=row.id,
        tenant_id=row.tenant_id,
        assignment_id=row.assignment_id,
        acknowledged_on=row.acknowledged_on,
        recorded_by_name=row.recorded_by_name,
        evidence=ProofView.model_validate(proof) if proof is not None else None,
    )


@router.get("/assignments/{assignment_id}/acknowledgment")
def get_acknowledgment(
    tenant_id: UUID,
    assignment_id: UUID,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> AcknowledgmentState:
    actor = training_actor(db, auth, tenant_id, response)
    assignment, unit, status = training_assignment_scope(db, actor, assignment_id)
    receipt = _receipt(db, actor, assignment_id)
    return AcknowledgmentState(
        tenant_id=actor.tenant_id,
        assignment_id=assignment_id,
        receipt=receipt,
        can_record=receipt is None and _can_record(db, assignment, unit, status),
    )


@router.get("/assignments/{assignment_id}/acknowledgment/evidence")
def acknowledgment_evidence(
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
    assignment, unit, status = training_assignment_scope(db, actor, assignment_id)
    _require_receipt_authority(db, assignment, unit, status)
    return released_training_evidence(db, actor, unit, search, limit, offset)


@router.post(
    "/assignments/{assignment_id}/acknowledgment",
    status_code=201,
    dependencies=[Depends(require_csrf)],
)
def record_acknowledgment(
    tenant_id: UUID,
    assignment_id: UUID,
    body: AcknowledgmentInput,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> AcknowledgmentView:
    actor = training_actor(db, auth, tenant_id, response)
    assignment, unit, status = training_assignment_scope(db, actor, assignment_id)
    _require_receipt_authority(db, assignment, unit, status)
    assigned_on = assignment.created_at.astimezone(UTC).date()
    if not assigned_on <= body.acknowledged_on <= datetime.now(UTC).date():
        raise HTTPException(422, "acknowledgment date must be between assignment and today")
    ack_id = uuid4()
    acknowledgment = TrainingAcknowledgment(
        id=ack_id,
        tenant_id=actor.tenant_id,
        unit_id=unit,
        assignment_id=assignment_id,
        acknowledged_on=body.acknowledged_on,
    )
    proof = TrainingAcknowledgmentEvidence(
        id=ack_id,
        tenant_id=actor.tenant_id,
        unit_id=unit,
        document_id=body.document_id,
        revision_id=body.revision_id,
    )
    db.add_all((acknowledgment, proof))
    commit_training_change(db, actor, acknowledgment, request, "training_acknowledgment.recorded")
    return _receipt_view(acknowledgment, proof)


_DUE_ASSIGNMENTS = text("""
SELECT a.id, a.tenant_id, a.id AS assignment_id, e.full_name AS employee_name,
       a.course_title, a.due_on AS target_date
FROM public.training_assignments AS a JOIN public.employee_profiles AS e
  ON e.id = a.employee_id AND e.tenant_id = a.tenant_id
WHERE a.tenant_id = :tenant AND a.status = 'assigned' AND e.status = 'active'
  AND a.due_on <= :through
ORDER BY a.due_on, a.id LIMIT :take OFFSET :skip
""")

_DUE_COMPETENCE = text("""
WITH latest AS (
  SELECT DISTINCT ON (a.employee_id, a.course_id)
    t.id, a.tenant_id, a.id AS assignment_id, e.full_name AS employee_name,
    a.course_title, t.valid_until AS target_date, t.outcome
  FROM public.training_assessments AS t
  JOIN public.training_assignments AS a ON a.id = t.assignment_id AND a.tenant_id = t.tenant_id
  JOIN public.employee_profiles AS e ON e.id = a.employee_id AND e.tenant_id = a.tenant_id
  WHERE t.tenant_id = :tenant AND t.unit_id = e.unit_id AND e.status = 'active'
  ORDER BY a.employee_id, a.course_id, t.assessed_on DESC, t.created_at DESC, t.id DESC
)
SELECT id, tenant_id, assignment_id, employee_name, course_title, target_date FROM latest
WHERE outcome = 'competent' AND target_date <= :through
ORDER BY target_date, id LIMIT :take OFFSET :skip
""")

_PENDING_ACKNOWLEDGMENTS = text("""
SELECT a.id, a.tenant_id, a.id AS assignment_id, e.full_name AS employee_name,
       a.course_title, (a.created_at AT TIME ZONE 'UTC')::date AS target_date
FROM public.training_assignments AS a JOIN public.employee_profiles AS e
  ON e.id = a.employee_id AND e.tenant_id = a.tenant_id
WHERE a.tenant_id = :tenant AND a.status = 'assigned' AND e.status = 'active'
  AND NOT EXISTS (
    SELECT 1 FROM public.training_acknowledgments AS receipt
    WHERE receipt.tenant_id = a.tenant_id AND receipt.assignment_id = a.id
  )
ORDER BY a.created_at, a.id LIMIT :take OFFSET :skip
""")

_FOLLOW_UP = {
    "assignments": _DUE_ASSIGNMENTS,
    "competence": _DUE_COMPETENCE,
    "acknowledgments": _PENDING_ACKNOWLEDGMENTS,
}


def _status(kind: FollowUpKind, target: date, today: date) -> FollowUpStatus:
    if kind == "acknowledgments":
        return "pending"
    if target < today:
        return "overdue"
    return "due_today" if target == today else "upcoming"


@router.get("/follow-up")
def follow_up(
    tenant_id: UUID,
    response: Response,
    db: DB,
    auth: Authenticated,
    kind: FollowUpKind = "assignments",
    window_days: Annotated[int, Query(ge=1, le=90)] = 30,
    limit: Limit = 25,
    offset: Offset = 0,
) -> TrainingPage[FollowUpItem]:
    actor = training_actor(db, auth, tenant_id, response)
    today = datetime.now(UTC).date()
    rows = (
        db.execute(
            _FOLLOW_UP[kind],
            {
                "tenant": actor.tenant_id,
                "through": today + timedelta(days=window_days),
                "take": limit + 1,
                "skip": offset,
            },
        )
        .mappings()
        .all()
    )
    return TrainingPage(
        items=[
            FollowUpItem.model_validate({**row, "status": _status(kind, row["target_date"], today)})
            for row in rows[:limit]
        ],
        has_more=len(rows) > limit,
    )
