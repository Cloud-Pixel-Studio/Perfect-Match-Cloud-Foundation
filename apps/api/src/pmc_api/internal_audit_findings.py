"""Record scoped findings against completed, immutable execution results."""

from __future__ import annotations

import hashlib
from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, StringConstraints
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from pmc_api import audit_service
from pmc_api.auth import Authenticated, require_csrf
from pmc_api.database import get_db
from pmc_api.internal_audit_execution import _assigned_auditor, _lock_activity, _scope
from pmc_api.internal_audit_independence import _no_store
from pmc_api.internal_audits import _db_error
from pmc_api.models import QMSInternalAudit
from pmc_api.organization_service import OrganizationActor
from pmc_api.qms_access import require_capability

router = APIRouter(
    prefix="/internal-audits/audits", tags=["audit-findings"], dependencies=[Depends(_no_store)]
)
DB = Annotated[Session, Depends(get_db)]
_BASE = "/{audit_id}/execution/{item_id}/findings"
Classification = Literal["conformity", "nonconformity", "opportunity", "observation"]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
Observation = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)
]
Reason = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]


class FindingInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    source_result_id: UUID
    criterion_id: UUID
    classification: Classification
    title: Title
    observations: Observation


class Withdrawal(BaseModel):
    model_config = ConfigDict(extra="forbid")
    reason: Reason


class Finding(BaseModel):
    id: UUID
    audit_id: UUID
    unit_id: UUID
    agenda_item_id: UUID
    source_result_id: UUID
    source_result_version: int
    criterion_id: UUID
    criterion_title: str
    criterion_reference: str
    classification: Classification
    title: str
    observations: str
    author_id: UUID
    author_name: str
    recorded_at: datetime
    withdrawn_at: datetime | None
    withdrawal_reason: str | None


class FindingPage(BaseModel):
    audit_id: UUID
    unit_id: UUID
    agenda_item_id: UUID
    actor_id: UUID
    latest_result_id: UUID | None
    can_record: bool
    can_withdraw: bool
    items: list[Finding]
    has_more: bool


class CriterionOption(BaseModel):
    id: UUID
    title: str
    reference: str


def _params(parent: QMSInternalAudit, item_id: UUID) -> dict[str, UUID]:
    return {"audit": parent.id, "unit": parent.unit_id, "tenant": parent.tenant_id, "item": item_id}


@router.get(_BASE)
def list_findings(
    audit_id: UUID,
    item_id: UUID,
    db: DB,
    authenticated: Authenticated,
    limit: Annotated[int, Query(ge=1, le=50)] = 20,
    offset: Annotated[int, Query(ge=0, le=1_000_000)] = 0,
) -> FindingPage:
    actor, parent = _scope(audit_id, db, authenticated)
    assigned = _assigned_auditor(db, parent, item_id)
    params = _params(parent, item_id)
    current = db.execute(
        text("""
SELECT id,outcome FROM qms_audit_activity_results
WHERE agenda_item_id=:item AND audit_id=:audit AND unit_id=:unit AND tenant_id=:tenant
ORDER BY result_version DESC LIMIT 1
"""),
        params,
    ).one_or_none()
    rows = (
        db.execute(
            text("""
SELECT * FROM qms_audit_findings
WHERE agenda_item_id=:item AND audit_id=:audit AND unit_id=:unit AND tenant_id=:tenant
ORDER BY recorded_at DESC,id DESC LIMIT :limit OFFSET :offset
"""),
            {**params, "limit": limit + 1, "offset": offset},
        )
        .mappings()
        .all()
    )
    can_write = assigned == actor.user_id and bool(
        db.scalar(
            text("SELECT qms_has_capability('audits.execute',:unit)"), {"unit": parent.unit_id}
        )
    )
    return FindingPage(
        audit_id=parent.id,
        unit_id=parent.unit_id,
        agenda_item_id=item_id,
        actor_id=actor.user_id,
        latest_result_id=current.id if current else None,
        can_record=bool(current and current.outcome == "completed" and can_write),
        can_withdraw=can_write,
        items=[Finding.model_validate(row) for row in rows[:limit]],
        has_more=len(rows) > limit,
    )


@router.get(_BASE + "/criteria")
def criteria_for_activity(
    audit_id: UUID,
    item_id: UUID,
    db: DB,
    authenticated: Authenticated,
    q: Annotated[str, Query(max_length=160)] = "",
) -> list[CriterionOption]:
    _, parent = _scope(audit_id, db, authenticated)
    _assigned_auditor(db, parent, item_id)
    rows = db.execute(
        text("""
SELECT c.id,c.title,c.reference
FROM qms_audit_criteria c JOIN qms_audit_agenda_items a
 ON a.audit_id=c.audit_id AND a.unit_id=c.unit_id AND a.tenant_id=c.tenant_id
WHERE a.id=:item AND a.audit_id=:audit AND a.unit_id=:unit AND a.tenant_id=:tenant
 AND c.status='active' AND (c.scope_id IS NULL OR c.scope_id=a.scope_id)
 AND (strpos(lower(c.title),lower(:q))>0 OR strpos(lower(c.reference),lower(:q))>0)
ORDER BY c.sequence,c.id LIMIT 50
"""),
        {**_params(parent, item_id), "q": q.strip()},
    ).mappings()
    return [CriterionOption.model_validate(row) for row in rows]


def _edit_scope(
    audit_id: UUID, item_id: UUID, db: Session, authenticated: Authenticated
) -> tuple[OrganizationActor, QMSInternalAudit]:
    actor, parent = _scope(audit_id, db, authenticated)
    if _assigned_auditor(db, parent, item_id) != actor.user_id:
        raise HTTPException(403, "only the assigned auditor can record or withdraw a finding")
    require_capability(db, "audits.execute", parent.unit_id)
    _lock_activity(db, item_id)
    require_capability(db, "audits.execute", parent.unit_id)
    require_capability(db, "documents.read", parent.unit_id)
    return actor, parent


def _finding(
    db: Session, parent: QMSInternalAudit, item_id: UUID, finding_id: UUID
) -> Finding | None:
    row = (
        db.execute(
            text("""
SELECT * FROM qms_audit_findings WHERE id=:id AND agenda_item_id=:item AND audit_id=:audit
 AND unit_id=:unit AND tenant_id=:tenant
"""),
            {**_params(parent, item_id), "id": finding_id},
        )
        .mappings()
        .one_or_none()
    )
    return Finding.model_validate(row) if row is not None else None


def _ledger(db: Session, actor: OrganizationActor, request: Request, row: Finding) -> None:
    audit_service.record_internal_audit(
        db,
        tenant_id=actor.tenant_id,
        actor_user_id=actor.user_id,
        actor_display_name=actor.display_name,
        actor_role=actor.role,
        action="internal_audit.updated",
        resource_id=row.audit_id,
        request_id=request.state.request_id,
        old_values=None,
        new_values={
            "unit_id": str(row.unit_id),
            "finding_id": str(row.id),
            "finding_criterion_id": str(row.criterion_id),
            "finding_result_id": str(row.source_result_id),
            "finding_classification": row.classification,
            "finding_title_hash": hashlib.sha256(row.title.encode()).hexdigest(),
            "finding_observations_hash": hashlib.sha256(row.observations.encode()).hexdigest(),
            "finding_withdrawal_hash": hashlib.sha256(row.withdrawal_reason.encode()).hexdigest()
            if row.withdrawal_reason
            else None,
            "decision": "withdraw_finding" if row.withdrawn_at else "record_finding",
        },
    )


@router.post(_BASE, status_code=201, dependencies=[Depends(require_csrf)])
def record_finding(
    audit_id: UUID,
    item_id: UUID,
    body: FindingInput,
    request: Request,
    db: DB,
    authenticated: Authenticated,
) -> Finding:
    try:
        actor, parent = _edit_scope(audit_id, item_id, db, authenticated)
        existing = _finding(db, parent, item_id, body.id)
        if existing is not None:
            if any(getattr(existing, k) != v for k, v in body.model_dump().items()):
                raise HTTPException(409, "finding ID already used for another result")
            db.rollback()
            return existing
        saved = (
            db.execute(
                text("""
INSERT INTO qms_audit_findings(id,tenant_id,unit_id,audit_id,agenda_item_id,
 source_result_id,criterion_id,classification,title,observations,author_id)
VALUES (:id,:tenant,:unit,:audit,:item,:source_result_id,:criterion_id,
 :classification,:title,:observations,:author)
RETURNING *
"""),
                {**_params(parent, item_id), **body.model_dump(), "author": actor.user_id},
            )
            .mappings()
            .one()
        )
        finding = Finding.model_validate(saved)
        _ledger(db, actor, request, finding)
        db.commit()
        return finding
    except DBAPIError as error:
        _db_error(db, error)
        raise
    except Exception:
        db.rollback()
        raise


@router.post(_BASE + "/{finding_id}/withdraw", dependencies=[Depends(require_csrf)])
def withdraw_finding(
    audit_id: UUID,
    item_id: UUID,
    finding_id: UUID,
    body: Withdrawal,
    request: Request,
    db: DB,
    authenticated: Authenticated,
) -> Finding:
    try:
        actor, parent = _edit_scope(audit_id, item_id, db, authenticated)
        existing = _finding(db, parent, item_id, finding_id)
        if existing is None:
            raise HTTPException(404, "audit finding not found")
        if existing.author_id != actor.user_id:
            raise HTTPException(403, "only the author can withdraw the finding")
        if existing.withdrawn_at is not None:
            if existing.withdrawal_reason != body.reason:
                raise HTTPException(409, "finding was already withdrawn")
            db.rollback()
            return existing
        row = (
            db.execute(
                text("""
UPDATE qms_audit_findings SET withdrawal_reason=:reason
WHERE id=:id AND agenda_item_id=:item AND audit_id=:audit AND unit_id=:unit AND tenant_id=:tenant
 AND withdrawn_at IS NULL RETURNING *
"""),
                {**_params(parent, item_id), "id": finding_id, "reason": body.reason},
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            raise HTTPException(409, "the finding or its authority changed")
        finding = Finding.model_validate(row)
        _ledger(db, actor, request, finding)
        db.commit()
        return finding
    except DBAPIError as error:
        _db_error(db, error)
        raise
    except Exception:
        db.rollback()
        raise
