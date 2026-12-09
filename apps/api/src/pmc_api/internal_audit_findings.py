"""Record scoped findings against completed, immutable execution results."""

from __future__ import annotations

import hashlib
from datetime import UTC, datetime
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
from pmc_api.nonconformities import Code, NCRInput, Severity, get_ncr, insert_ncr_draft
from pmc_api.organization_service import OrganizationActor
from pmc_api.qms_access import require_capability

router = APIRouter(
    prefix="/internal-audits/audits", tags=["audit-findings"], dependencies=[Depends(_no_store)]
)
ncr_origin_router = APIRouter(
    prefix="/nonconformities", tags=["audit-findings"], dependencies=[Depends(_no_store)]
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


class LinkedNCR(BaseModel):
    id: UUID
    code: str
    state: str


class NCRIntake(BaseModel):
    model_config = ConfigDict(extra="forbid")
    process_id: UUID
    code: Code
    severity: Severity
    title: Title
    description: Observation


class NCRProcess(BaseModel):
    id: UUID
    code: str
    name: str


class NCRProcessOptions(BaseModel):
    fixed: bool
    items: list[NCRProcess]


class FindingOrigin(BaseModel):
    audit_id: UUID
    agenda_item_id: UUID
    finding_id: UUID
    title: str
    criterion_reference: str
    source_result_version: int
    withdrawn_at: datetime | None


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
    linked_ncr: LinkedNCR | None = None


class FindingPage(BaseModel):
    audit_id: UUID
    unit_id: UUID
    agenda_item_id: UUID
    actor_id: UUID
    latest_result_id: UUID | None
    can_record: bool
    can_withdraw: bool
    can_create_ncr: bool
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
    actor, parent = _scope(audit_id, db, authenticated, historical=True)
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
SELECT f.*, CASE WHEN n.id IS NOT NULL THEN
 jsonb_build_object('id',n.id,'code',n.code,'state',n.state) END AS linked_ncr
FROM qms_audit_findings f
LEFT JOIN qms_audit_finding_ncrs l
 ON l.finding_id=f.id AND l.tenant_id=f.tenant_id AND l.unit_id=f.unit_id
LEFT JOIN qms_nonconformities n ON n.id=l.ncr_id AND n.tenant_id=l.tenant_id AND n.unit_id=l.unit_id
WHERE f.agenda_item_id=:item AND f.audit_id=:audit AND f.unit_id=:unit AND f.tenant_id=:tenant
ORDER BY f.recorded_at DESC,f.id DESC LIMIT :limit OFFSET :offset
"""),
            {**params, "limit": limit + 1, "offset": offset},
        )
        .mappings()
        .all()
    )
    can_write = (
        parent.state == "in_progress"
        and assigned == actor.user_id
        and bool(
            db.scalar(
                text("SELECT qms_has_capability('audits.execute',:unit)"), {"unit": parent.unit_id}
            )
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
        can_create_ncr=bool(
            db.scalar(
                text("""SELECT qms_has_capability('ncr.read',:unit)
                    AND qms_has_capability('ncr.manage',:unit)
                    AND qms_has_capability('processes.read',:unit)"""),
                {"unit": parent.unit_id},
            )
        ),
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
        raise HTTPException(403, "only the assigned auditor can change finding records")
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


def _require_ncr_intake(db: Session, unit_id: UUID) -> None:
    for capability in ("ncr.read", "ncr.manage", "processes.read"):
        require_capability(db, capability, unit_id)


def _eligible_ncr_source(finding: Finding) -> None:
    if finding.classification != "nonconformity" or finding.withdrawn_at is not None:
        raise HTTPException(409, "NCR intake requires an active nonconformity finding")


@router.get(_BASE + "/{finding_id}/ncr-processes")
def finding_ncr_processes(
    audit_id: UUID,
    item_id: UUID,
    finding_id: UUID,
    db: DB,
    authenticated: Authenticated,
    q: Annotated[str, Query(max_length=160)] = "",
) -> NCRProcessOptions:
    _, parent = _scope(audit_id, db, authenticated, historical=True)
    _require_ncr_intake(db, parent.unit_id)
    finding = _finding(db, parent, item_id, finding_id)
    if finding is None:
        raise HTTPException(404, "audit finding not found")
    _eligible_ncr_source(finding)
    params = _params(parent, item_id)
    process_id = db.scalar(
        text("""
SELECT s.process_id FROM qms_audit_agenda_items a
JOIN qms_audit_scopes s ON s.id=a.scope_id AND s.audit_id=a.audit_id
 AND s.tenant_id=a.tenant_id AND s.unit_id=a.unit_id AND s.status='active'
WHERE a.id=:item AND a.audit_id=:audit AND a.tenant_id=:tenant AND a.unit_id=:unit
"""),
        params,
    )
    rows = db.execute(
        text("""
SELECT id,code,name FROM qms_processes WHERE tenant_id=:tenant AND unit_id=:unit AND status='active'
 AND (CASE WHEN CAST(:fixed AS uuid) IS NOT NULL THEN id=:fixed
      ELSE strpos(lower(code),lower(:q))>0 OR strpos(lower(name),lower(:q))>0 END)
ORDER BY sequence,code,id LIMIT 50
"""),
        {"tenant": parent.tenant_id, "unit": parent.unit_id, "fixed": process_id, "q": q.strip()},
    ).mappings()
    return NCRProcessOptions(
        fixed=process_id is not None,
        items=[NCRProcess.model_validate(row) for row in rows],
    )


@router.post(_BASE + "/{finding_id}/ncr", status_code=201, dependencies=[Depends(require_csrf)])
def create_finding_ncr(
    audit_id: UUID,
    item_id: UUID,
    finding_id: UUID,
    body: NCRIntake,
    request: Request,
    db: DB,
    authenticated: Authenticated,
) -> LinkedNCR:
    try:
        actor, parent = _scope(audit_id, db, authenticated, historical=True)
        _require_ncr_intake(db, parent.unit_id)
        _lock_activity(db, item_id)
        require_capability(db, "audits.read", parent.unit_id)
        require_capability(db, "documents.read", parent.unit_id)
        _require_ncr_intake(db, parent.unit_id)
        finding = _finding(db, parent, item_id, finding_id)
        if finding is None:
            raise HTTPException(404, "audit finding not found")
        params = {"finding": finding.id, "unit": parent.unit_id, "tenant": parent.tenant_id}
        existing = (
            db.execute(
                text("""
SELECT n.id,n.code,n.state,l.process_id,l.intake_code,l.intake_severity,
 l.intake_name_hash,l.intake_description_hash
FROM qms_audit_finding_ncrs l
JOIN qms_nonconformities n ON n.id=l.ncr_id AND n.tenant_id=l.tenant_id AND n.unit_id=l.unit_id
WHERE l.finding_id=:finding AND l.tenant_id=:tenant AND l.unit_id=:unit
"""),
                params,
            )
            .mappings()
            .one_or_none()
        )
        if existing is not None:
            if (
                existing["process_id"] != body.process_id
                or existing["intake_code"] != body.code
                or existing["intake_severity"] != body.severity
                or existing["intake_name_hash"] != hashlib.sha256(body.title.encode()).hexdigest()
                or existing["intake_description_hash"]
                != hashlib.sha256(body.description.encode()).hexdigest()
            ):
                raise HTTPException(409, "the finding already has a linked NCR")
            response = LinkedNCR.model_validate(existing)
            db.rollback()
            return response
        _eligible_ncr_source(finding)
        draft = insert_ncr_draft(
            db,
            actor,
            request.state.request_id,
            NCRInput(
                unit_id=parent.unit_id,
                process_id=body.process_id,
                code=body.code,
                name=body.title,
                description=body.description,
                source_type="audit",
                detected_date=finding.recorded_at.astimezone(UTC).date(),
                severity=body.severity,
            ),
        )
        db.execute(
            text("""
INSERT INTO qms_audit_finding_ncrs(finding_id,ncr_id,tenant_id,unit_id,process_id,actor_id,
 intake_code,intake_severity)
VALUES (:finding,:ncr,:tenant,:unit,:process,:actor,:code,:severity)
"""),
            {
                **params,
                "ncr": draft.id,
                "process": body.process_id,
                "actor": actor.user_id,
                "code": body.code,
                "severity": body.severity,
            },
        )
        audit_service.record_internal_audit(
            db,
            tenant_id=actor.tenant_id,
            actor_user_id=actor.user_id,
            actor_display_name=actor.display_name,
            actor_role=actor.role,
            action="internal_audit.updated",
            resource_id=parent.id,
            request_id=request.state.request_id,
            old_values=None,
            new_values={
                "unit_id": str(parent.unit_id),
                "finding_id": str(finding.id),
                "finding_result_id": str(finding.source_result_id),
                "finding_ncr_id": str(draft.id),
                "decision": "create_finding_ncr",
            },
        )
        linked = LinkedNCR(id=draft.id, code=draft.code, state=draft.state)
        db.commit()
        return linked
    except DBAPIError as error:
        _db_error(db, error)
        raise
    except Exception:
        db.rollback()
        raise


@ncr_origin_router.get("/{ncr_id}/audit-origin")
def ncr_audit_origin(ncr_id: UUID, db: DB, authenticated: Authenticated) -> FindingOrigin | None:
    ncr = get_ncr(db, authenticated, ncr_id)
    row = (
        db.execute(
            text("""
SELECT f.audit_id,f.agenda_item_id,f.id AS finding_id,f.title,f.criterion_reference,
 f.source_result_version,f.withdrawn_at
FROM qms_audit_finding_ncrs l JOIN qms_audit_findings f
 ON f.id=l.finding_id AND f.tenant_id=l.tenant_id AND f.unit_id=l.unit_id
WHERE l.ncr_id=:ncr AND l.tenant_id=:tenant AND l.unit_id=:unit
"""),
            {"ncr": ncr.id, "tenant": ncr.tenant_id, "unit": ncr.unit_id},
        )
        .mappings()
        .one_or_none()
    )
    return FindingOrigin.model_validate(row) if row is not None else None
