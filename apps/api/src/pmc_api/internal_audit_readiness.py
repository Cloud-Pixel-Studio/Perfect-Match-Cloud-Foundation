"""Review and record audit plan readiness without changing the planning revision."""

from __future__ import annotations

from datetime import datetime
from typing import Annotated
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from pmc_api import audit_service
from pmc_api.auth import Authenticated, require_csrf
from pmc_api.database import get_db
from pmc_api.internal_audit_independence import _no_store
from pmc_api.internal_audits import InternalAuditResponse, _audit, _audit_values, _db_error, _record
from pmc_api.qms_access import actor_context, require_capability

router = APIRouter(
    prefix="/internal-audits/audits", tags=["audit-readiness"], dependencies=[Depends(_no_store)]
)
DB = Annotated[Session, Depends(get_db)]


class ReadinessReceipt(BaseModel):
    id: UUID
    audit_id: UUID
    unit_id: UUID
    source_audit_version: int
    independence_version: int
    competence_version: int
    reviewer_user_id: UUID
    reviewer_name_snapshot: str
    recorded_at: datetime


class ReadinessInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source_audit_version: int = Field(ge=1, strict=True)
    independence_version: int = Field(ge=1, strict=True)
    competence_version: int = Field(ge=1, strict=True)


class StartEligibility(BaseModel):
    receipt_id: UUID | None
    blockers: list[str]


class StartInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_version: int = Field(ge=1, strict=True)
    readiness_receipt_id: UUID


class ReadinessSummary(BaseModel):
    audit_id: UUID
    unit_id: UUID
    audit_version: int
    actor_user_id: UUID
    latest_receipt: ReadinessReceipt | None
    current_assessments: ReadinessInput | None
    blockers: list[str]
    can_record: bool
    start: StartEligibility | None


_COLUMNS = (
    "id,audit_id,unit_id,source_audit_version,independence_version,"
    "competence_version,reviewer_user_id,reviewer_name_snapshot,recorded_at"
)


@router.get("/{audit_id}/readiness")
def get_readiness(audit_id: UUID, db: DB, authenticated: Authenticated) -> ReadinessSummary:
    actor = actor_context(db, authenticated)
    parent = _audit(db, actor, audit_id)
    latest = (
        db.execute(
            text(f"""
SELECT {_COLUMNS} FROM qms_audit_readiness_receipts
WHERE audit_id=:audit AND tenant_id=:tenant AND unit_id=:unit
ORDER BY source_audit_version DESC,independence_version DESC,competence_version DESC LIMIT 1
"""),  # noqa: S608 -- fixed column names.
            {"audit": parent.id, "tenant": parent.tenant_id, "unit": parent.unit_id},
        )
        .mappings()
        .one_or_none()
    )
    receipt = ReadinessReceipt.model_validate(latest) if latest is not None else None
    assessments = None
    blockers = ["review_access"]
    can_record = False
    if db.scalar(
        text(
            "SELECT qms_has_capability('audits.review',:unit) AND "
            "qms_has_capability('documents.read',:unit)"
        ),
        {"unit": parent.unit_id},
    ):
        try:
            snapshot = db.execute(
                text("SELECT * FROM qms_audit_readiness(:audit)"), {"audit": parent.id}
            ).one()
        except DBAPIError as error:
            _db_error(db, error)
            raise
        if snapshot.audit_version != parent.row_version:
            raise HTTPException(409, "audit plan changed; refresh readiness")
        blockers = list(snapshot.blockers)
        if snapshot.independence_version and snapshot.competence_version:
            assessments = ReadinessInput(
                source_audit_version=parent.row_version,
                independence_version=snapshot.independence_version,
                competence_version=snapshot.competence_version,
            )
        already_recorded = receipt is not None and assessments == ReadinessInput(
            **receipt.model_dump(include=set(ReadinessInput.model_fields))
        )
        if already_recorded:
            blockers.append("already_recorded")
        can_record = assessments is not None and not blockers

    start = None
    if (
        parent.state == "planned"
        and parent.lead_auditor_user_id == actor.user_id
        and db.scalar(
            text(
                "SELECT qms_has_capability('audits.execute',:unit) AND "
                "qms_has_capability('documents.read',:unit)"
            ),
            {"unit": parent.unit_id},
        )
    ):
        receipt_id = receipt.id if receipt else None
        try:
            start_blockers = db.scalar(
                text("SELECT qms_audit_start_blockers(:audit,:receipt)"),
                {"audit": parent.id, "receipt": receipt_id},
            )
        except DBAPIError as error:
            _db_error(db, error)
            raise
        start = StartEligibility(receipt_id=receipt_id, blockers=list(start_blockers))

    return ReadinessSummary(
        audit_id=parent.id,
        unit_id=parent.unit_id,
        audit_version=parent.row_version,
        actor_user_id=actor.user_id,
        latest_receipt=receipt,
        current_assessments=assessments,
        blockers=blockers,
        can_record=can_record,
        start=start,
    )


@router.post("/{audit_id}/readiness", status_code=201, dependencies=[Depends(require_csrf)])
def record_readiness(
    audit_id: UUID, body: ReadinessInput, request: Request, db: DB, authenticated: Authenticated
) -> ReadinessReceipt:
    actor = actor_context(db, authenticated)
    parent = _audit(db, actor, audit_id)
    require_capability(db, "audits.review", parent.unit_id)
    require_capability(db, "documents.read", parent.unit_id)
    parent = _audit(db, actor, audit_id, lock=True)
    if parent.row_version != body.source_audit_version:
        raise HTTPException(409, "audit plan version changed; refresh readiness")

    try:
        row = (
            db.execute(
                text(f"""
INSERT INTO qms_audit_readiness_receipts
 (id,audit_id,tenant_id,unit_id,source_audit_version,independence_version,
  competence_version,reviewer_user_id)
VALUES (:id,:audit,:tenant,:unit,:source_audit_version,:independence_version,
        :competence_version,:reviewer)
RETURNING {_COLUMNS}
"""),  # noqa: S608 -- fixed column names.
                {
                    "id": uuid4(),
                    "audit": parent.id,
                    "tenant": parent.tenant_id,
                    "unit": parent.unit_id,
                    "reviewer": actor.user_id,
                    **body.model_dump(),
                },
            )
            .mappings()
            .one()
        )
        receipt = ReadinessReceipt.model_validate(row)
        before = _audit_values(parent)
        audit_service.record_internal_audit(
            db,
            tenant_id=actor.tenant_id,
            actor_user_id=actor.user_id,
            actor_display_name=receipt.reviewer_name_snapshot,
            actor_role=actor.role,
            action="internal_audit.updated",
            resource_id=parent.id,
            request_id=request.state.request_id,
            old_values=before,
            new_values={
                **before,
                "decision": "confirm_readiness",
                "readiness_receipt_id": str(receipt.id),
                "readiness_independence_version": receipt.independence_version,
                "readiness_competence_version": receipt.competence_version,
                "readiness_recorded_at": receipt.recorded_at.isoformat(),
            },
        )
        db.commit()
    except DBAPIError as error:
        _db_error(db, error)
        raise
    except Exception:
        db.rollback()
        raise
    return receipt


@router.post(
    "/{audit_id}/start", response_model=InternalAuditResponse, dependencies=[Depends(require_csrf)]
)
def start_audit(
    audit_id: UUID, body: StartInput, request: Request, db: DB, authenticated: Authenticated
) -> InternalAuditResponse:
    actor = actor_context(db, authenticated)
    parent = _audit(db, actor, audit_id)
    require_capability(db, "audits.execute", parent.unit_id)
    require_capability(db, "documents.read", parent.unit_id)
    if parent.lead_auditor_user_id != actor.user_id:
        raise HTTPException(403, "only the audit lead can start this audit")
    if parent.state != "planned" or parent.row_version != body.expected_version:
        raise HTTPException(409, "audit plan changed; refresh before starting")
    before = _audit_values(parent)
    try:
        updated_id = db.scalar(
            text("""
UPDATE qms_internal_audits SET state='in_progress', start_readiness_id=:receipt,
 row_version=row_version+1
WHERE id=:audit AND tenant_id=:tenant AND unit_id=:unit AND lead_auditor_user_id=:lead
 AND state='planned' AND row_version=:version RETURNING id
"""),
            {
                "receipt": body.readiness_receipt_id,
                "audit": parent.id,
                "tenant": parent.tenant_id,
                "unit": parent.unit_id,
                "lead": actor.user_id,
                "version": body.expected_version,
            },
        )
        if updated_id is None:
            raise HTTPException(409, "audit plan or authority changed; refresh before starting")
        db.refresh(parent)
        _record(
            db,
            actor,
            request.state.request_id,
            parent,
            "internal_audit.transitioned",
            before,
            "start_confirmed_audit",
        )
        result = InternalAuditResponse.model_validate(parent)
        db.commit()
    except DBAPIError as error:
        _db_error(db, error)
        raise
    except Exception:
        db.rollback()
        raise
    return result
