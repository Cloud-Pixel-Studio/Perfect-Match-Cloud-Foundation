"""Read and append operational results to activities in a confirmed audit plan."""

from __future__ import annotations

import hashlib
from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from pmc_api import audit_service
from pmc_api.auth import Authenticated, require_csrf
from pmc_api.database import get_db
from pmc_api.internal_audit_independence import _no_store
from pmc_api.internal_audits import _audit, _db_error
from pmc_api.models import QMSInternalAudit
from pmc_api.organization_service import OrganizationActor
from pmc_api.qms_access import actor_context, require_capability

router = APIRouter(
    prefix="/internal-audits/audits", tags=["audit-execution"], dependencies=[Depends(_no_store)]
)
DB = Annotated[Session, Depends(get_db)]
Outcome = Literal["completed", "not_performed"]


class ActivityResult(BaseModel):
    id: UUID
    agenda_item_id: UUID
    audit_id: UUID
    unit_id: UUID
    result_version: int
    source_audit_version: int
    outcome: Outcome
    notes: str
    actor_user_id: UUID
    actor_name_snapshot: str
    recorded_at: datetime
    document_revision_id: UUID | None
    document_code_snapshot: str | None
    document_revision_snapshot: str | None
    file_sha256: str | None


class ResultInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    operation_id: UUID
    expected_audit_version: int = Field(ge=1, le=2_147_483_647, strict=True)
    expected_result_version: int = Field(ge=0, le=2_147_483_646, strict=True)
    outcome: Outcome
    notes: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]
    document_revision_id: UUID | None = None


class ExecutionItem(BaseModel):
    id: UUID
    sequence: int
    title: str
    auditor_name: str
    can_record: bool
    latest: ActivityResult | None


class ExecutionPage(BaseModel):
    audit_id: UUID
    unit_id: UUID
    audit_version: int
    actor_user_id: UUID
    items: list[ExecutionItem]
    has_more: bool


def _scope(
    audit_id: UUID, db: Session, authenticated: Authenticated, *, historical: bool = False
) -> tuple[OrganizationActor, QMSInternalAudit]:
    actor = actor_context(db, authenticated)
    parent = _audit(db, actor, audit_id)
    require_capability(db, "documents.read", parent.unit_id)
    states = {"in_progress", "reporting", "completed"} if historical else {"in_progress"}
    if parent.state not in states or parent.start_readiness_id is None:
        raise HTTPException(409, "audit execution requires a started audit")
    return actor, parent


@router.get("/{audit_id}/execution")
def list_execution(
    audit_id: UUID,
    db: DB,
    authenticated: Authenticated,
    limit: Annotated[int, Query(ge=1, le=50)] = 20,
    offset: Annotated[int, Query(ge=0, le=1_000_000)] = 0,
) -> ExecutionPage:
    actor, parent = _scope(audit_id, db, authenticated, historical=True)
    rows = (
        db.execute(
            text("""
SELECT a.id,a.sequence,a.title,t.display_name_snapshot AS auditor_name,
 :writable AND t.user_id=:actor AND t.status='active' AND t.team_role='auditor'
  AND qms_has_capability('audits.execute',a.unit_id) AS can_record,
 CASE WHEN latest.id IS NULL THEN NULL ELSE row_to_json(latest) END AS latest
FROM qms_audit_agenda_items a
JOIN qms_audit_team_members t ON t.id=a.auditor_team_member_id AND t.audit_id=a.audit_id
 AND t.unit_id=a.unit_id AND t.tenant_id=a.tenant_id
LEFT JOIN LATERAL (
 SELECT * FROM qms_audit_activity_results r
 WHERE r.agenda_item_id=a.id AND r.tenant_id=a.tenant_id AND r.unit_id=a.unit_id
 ORDER BY r.result_version DESC LIMIT 1
) latest ON true
WHERE a.audit_id=:audit AND a.unit_id=:unit AND a.tenant_id=:tenant AND a.status='active'
ORDER BY a.starts_at,a.sequence,a.id LIMIT :limit OFFSET :offset
"""),
            {
                "audit": parent.id,
                "unit": parent.unit_id,
                "tenant": parent.tenant_id,
                "actor": actor.user_id,
                "writable": parent.state == "in_progress",
                "limit": limit + 1,
                "offset": offset,
            },
        )
        .mappings()
        .all()
    )
    return ExecutionPage(
        audit_id=parent.id,
        unit_id=parent.unit_id,
        audit_version=parent.row_version,
        actor_user_id=actor.user_id,
        items=[ExecutionItem.model_validate(row) for row in rows[:limit]],
        has_more=len(rows) > limit,
    )


def _assigned_auditor(db: Session, parent: QMSInternalAudit, item_id: UUID) -> UUID:
    user_id: UUID | None = db.scalar(
        text("""
SELECT t.user_id FROM qms_audit_agenda_items a JOIN qms_audit_team_members t
 ON t.id=a.auditor_team_member_id AND t.audit_id=a.audit_id
 AND t.tenant_id=a.tenant_id AND t.unit_id=a.unit_id
WHERE a.id=:item AND a.audit_id=:audit AND a.tenant_id=:tenant AND a.unit_id=:unit
 AND a.status='active' AND t.status='active' AND t.team_role='auditor'
"""),
        {"item": item_id, "audit": parent.id, "unit": parent.unit_id, "tenant": parent.tenant_id},
    )
    if user_id is None:
        raise HTTPException(404, "audit activity not found")
    return user_id


@router.get("/{audit_id}/execution/{item_id}/results")
def list_results(
    audit_id: UUID,
    item_id: UUID,
    db: DB,
    authenticated: Authenticated,
    limit: Annotated[int, Query(ge=1, le=51)] = 21,
    offset: Annotated[int, Query(ge=0, le=1_000_000)] = 0,
) -> list[ActivityResult]:
    _, parent = _scope(audit_id, db, authenticated, historical=True)
    _assigned_auditor(db, parent, item_id)
    rows = db.execute(
        text("""
SELECT * FROM qms_audit_activity_results
WHERE agenda_item_id=:item AND audit_id=:audit AND tenant_id=:tenant AND unit_id=:unit
ORDER BY result_version DESC LIMIT :limit OFFSET :offset
"""),
        {
            "item": item_id,
            "audit": parent.id,
            "unit": parent.unit_id,
            "tenant": parent.tenant_id,
            "limit": limit,
            "offset": offset,
        },
    ).mappings()
    return [ActivityResult.model_validate(row) for row in rows]


def _lock_activity(db: Session, item_id: UUID) -> None:
    db.execute(
        text(
            "SELECT pg_advisory_xact_lock(hashtextextended("
            "'audit-activity-result:'||CAST(:item AS text),0))"
        ),
        {"item": item_id},
    )


@router.post(
    "/{audit_id}/execution/{item_id}/results", status_code=201, dependencies=[Depends(require_csrf)]
)
def record_result(
    audit_id: UUID,
    item_id: UUID,
    body: ResultInput,
    request: Request,
    db: DB,
    authenticated: Authenticated,
) -> ActivityResult:
    actor, parent = _scope(audit_id, db, authenticated)
    require_capability(db, "audits.execute", parent.unit_id)
    if _assigned_auditor(db, parent, item_id) != actor.user_id:
        raise HTTPException(403, "the assigned auditor must record the activity result")
    if parent.row_version != body.expected_audit_version:
        raise HTTPException(409, "audit version changed; refresh execution")
    params = {
        "id": body.operation_id,
        "item": item_id,
        "audit": parent.id,
        "unit": parent.unit_id,
        "tenant": parent.tenant_id,
        "actor": actor.user_id,
        "version": body.expected_result_version + 1,
        "audit_version": parent.row_version,
        "outcome": body.outcome,
        "notes": body.notes,
        "document": body.document_revision_id,
    }
    try:
        _lock_activity(db, item_id)
        require_capability(db, "audits.execute", parent.unit_id)
        previous = (
            db.execute(
                text("""
SELECT * FROM qms_audit_activity_results
WHERE id=:id AND agenda_item_id=:item AND audit_id=:audit AND tenant_id=:tenant AND unit_id=:unit
"""),
                params,
            )
            .mappings()
            .one_or_none()
        )
        if previous is not None:
            result = ActivityResult.model_validate(previous)
            if (
                result.actor_user_id,
                result.result_version,
                result.source_audit_version,
                result.outcome,
                result.notes,
                result.document_revision_id,
            ) != (
                actor.user_id,
                params["version"],
                body.expected_audit_version,
                body.outcome,
                body.notes,
                body.document_revision_id,
            ):
                raise HTTPException(409, "operation ID already used with a different result")
            db.rollback()
            return result
        saved = (
            db.execute(
                text("""
INSERT INTO qms_audit_activity_results
 (id,agenda_item_id,audit_id,unit_id,tenant_id,actor_user_id,result_version,
  source_audit_version,outcome,notes,document_revision_id)
VALUES (:id,:item,:audit,:unit,:tenant,:actor,:version,:audit_version,:outcome,:notes,:document)
RETURNING *
"""),
                params,
            )
            .mappings()
            .one()
        )
        result = ActivityResult.model_validate(saved)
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
                "row_version": parent.row_version,
                "execution_result_id": str(result.id),
                "execution_activity_id": str(item_id),
                "execution_result_version": result.result_version,
                "execution_outcome": result.outcome,
                "execution_notes_hash": hashlib.sha256(result.notes.encode()).hexdigest(),
                "execution_document_revision_id": str(result.document_revision_id)
                if result.document_revision_id
                else None,
            },
        )
        db.commit()
        return result
    except DBAPIError as error:
        _db_error(db, error)
        raise
    except Exception:
        db.rollback()
        raise
