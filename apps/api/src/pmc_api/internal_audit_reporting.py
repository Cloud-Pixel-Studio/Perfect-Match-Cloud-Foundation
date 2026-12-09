"""Issue and independently review an immutable internal-audit report."""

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
from pmc_api.internal_audits import InternalAuditResponse, _audit, _db_error
from pmc_api.models import QMSInternalAudit
from pmc_api.organization_service import OrganizationActor
from pmc_api.qms_access import actor_context, require_capability

router = APIRouter(
    prefix="/internal-audits/audits/{audit_id}/report",
    tags=["audit-reporting"],
    dependencies=[Depends(_no_store)],
)
DB = Annotated[Session, Depends(get_db)]
Digest = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")]
Version = Annotated[int, Field(ge=1, le=2_147_483_646, strict=True)]
Conclusion = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]
FollowUp = Annotated[str, StringConstraints(strip_whitespace=True, max_length=4000)]
Reason = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]


class ReportInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    expected_audit_version: Version
    snapshot_digest: Digest
    conclusion: Conclusion
    follow_up: FollowUp = ""


class ReviewInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_audit_version: Version
    decision: Literal["approve", "return"]
    reason: Reason


class ReportActivity(BaseModel):
    id: UUID
    sequence: int
    title: str
    result_id: UUID | None
    result_version: int | None
    outcome: Literal["completed", "not_performed"] | None
    document_revision_id: UUID | None
    document_code_snapshot: str | None
    document_revision_snapshot: str | None
    file_sha256: str | None


class ReportFinding(BaseModel):
    id: UUID
    agenda_item_id: UUID
    title: str
    classification: Literal["conformity", "nonconformity", "opportunity", "observation"]
    source_result_id: UUID
    source_result_version: int
    criterion_id: UUID
    criterion_reference: str
    withdrawn: bool


class Snapshot(BaseModel):
    activities: list[ReportActivity]
    findings: list[ReportFinding]


class Review(BaseModel):
    reviewer_id: UUID
    reviewer_name: str
    source_audit_version: int
    decision: Literal["approve", "return"]
    reason: str
    recorded_at: datetime


class ReportVersion(BaseModel):
    id: UUID
    report_version: int
    source_audit_version: int
    author_id: UUID
    author_name: str
    recorded_at: datetime
    snapshot_digest: Digest
    conclusion: str
    follow_up: str
    snapshot: Snapshot
    review: Review | None = None


class HistoryItem(BaseModel):
    id: UUID
    report_version: int
    recorded_at: datetime
    decision: Literal["approve", "return"] | None


class ReportWorkspace(BaseModel):
    audit_id: UUID
    unit_id: UUID
    audit_version: int
    preview: Snapshot | None
    preview_digest: Digest | None
    report: ReportVersion | None
    history: list[HistoryItem]
    more_history: bool
    can_submit: bool
    can_review: bool


class ReportResult(BaseModel):
    audit: InternalAuditResponse
    report: ReportVersion


_SELECT_REPORT = """
SELECT r.*,CASE WHEN d.report_id IS NOT NULL THEN to_jsonb(d) END AS review
FROM qms_audit_reports r LEFT JOIN qms_audit_report_reviews d
 ON (d.report_id,d.audit_id,d.tenant_id,d.unit_id)=(r.id,r.audit_id,r.tenant_id,r.unit_id)
WHERE r.audit_id=:audit AND r.unit_id=:unit AND r.tenant_id=:tenant
"""


def _scope(
    db: Session, authenticated: Authenticated, audit_id: UUID
) -> tuple[OrganizationActor, QMSInternalAudit]:
    actor = actor_context(db, authenticated)
    audit = _audit(db, actor, audit_id)
    require_capability(db, "documents.read", audit.unit_id)
    if not audit.start_readiness_id or audit.state not in {"in_progress", "reporting", "completed"}:
        raise HTTPException(409, "reporting requires a started audit")
    return actor, audit


def _scope_params(audit: QMSInternalAudit) -> dict[str, UUID]:
    return {"audit": audit.id, "unit": audit.unit_id, "tenant": audit.tenant_id}


def _report(
    db: Session, audit: QMSInternalAudit, report_id: UUID | None = None
) -> ReportVersion | None:
    query, params = _SELECT_REPORT, _scope_params(audit)
    if report_id is not None:
        query += " AND r.id=:id"
        params["id"] = report_id
    row = db.execute(text(query + " ORDER BY r.report_version DESC LIMIT 1"), params).mappings()
    found = row.one_or_none()
    return ReportVersion.model_validate(found) if found else None


def _lock(db: Session, audit: QMSInternalAudit) -> QMSInternalAudit:
    # The insert triggers also acquire the fieldwork locks in activity order.
    db.execute(
        text(
            "SELECT pg_advisory_xact_lock(hashtextextended('audit-report:'||CAST(:id AS text),0))"
        ),
        {"id": audit.id},
    ).close()
    db.refresh(audit)
    require_capability(db, "audits.read", audit.unit_id)
    require_capability(db, "documents.read", audit.unit_id)
    return audit


def _log(
    db: Session,
    actor: OrganizationActor,
    audit: QMSInternalAudit,
    report: ReportVersion,
    request: Request,
    operation: str,
    narrative: str,
) -> None:
    audit_service.record_internal_audit(
        db,
        tenant_id=actor.tenant_id,
        actor_user_id=actor.user_id,
        actor_display_name=actor.display_name,
        actor_role=actor.role,
        action="internal_audit.transitioned",
        resource_id=audit.id,
        request_id=request.state.request_id,
        old_values=None,
        new_values={
            "unit_id": str(audit.unit_id),
            "state": audit.state,
            "row_version": audit.row_version,
            "report_id": str(report.id),
            "report_version": report.report_version,
            "report_snapshot_digest": report.snapshot_digest,
            "report_decision_hash": hashlib.sha256(narrative.encode()).hexdigest(),
            "decision": operation,
        },
    )


@router.get("")
def get_report_workspace(
    audit_id: UUID,
    db: DB,
    authenticated: Authenticated,
    offset: Annotated[int, Query(ge=0, le=1_000_000)] = 0,
) -> ReportWorkspace:
    actor, audit = _scope(db, authenticated, audit_id)
    params = _scope_params(audit)
    preview = (
        db.execute(
            text("""
SELECT doc,encode(sha256(convert_to(doc::text,'UTF8')),'hex') AS digest
FROM (SELECT qms_audit_report_snapshot(:audit,:unit) AS doc) snapshot
"""),
            params,
        ).one()
        if audit.state == "in_progress"
        else None
    )
    can_submit, can_review = db.execute(
        text("""
SELECT qms_has_capability('audits.execute',:unit),
 qms_has_capability('audits.review',:unit) AND NOT EXISTS(
  SELECT 1 FROM qms_audit_team_members WHERE audit_id=:audit AND tenant_id=:tenant AND unit_id=:unit
  AND status='active' AND user_id=:actor
 )
"""),
        {**params, "actor": actor.user_id},
    ).one()
    recent = (
        db.execute(
            text("""
SELECT r.id,r.report_version,r.recorded_at,d.decision FROM qms_audit_reports r
LEFT JOIN qms_audit_report_reviews d ON d.report_id=r.id AND d.tenant_id=r.tenant_id
 AND d.unit_id=r.unit_id AND d.audit_id=r.audit_id
WHERE r.audit_id=:audit AND r.tenant_id=:tenant AND r.unit_id=:unit
ORDER BY r.report_version DESC LIMIT 11 OFFSET :offset
"""),
            {**params, "offset": offset},
        )
        .mappings()
        .all()
    )
    report = _report(db, audit)
    return ReportWorkspace(
        audit_id=audit.id,
        unit_id=audit.unit_id,
        audit_version=audit.row_version,
        preview=Snapshot.model_validate(preview.doc) if preview else None,
        preview_digest=preview.digest if preview else None,
        report=report,
        history=[HistoryItem.model_validate(row) for row in recent[:10]],
        more_history=len(recent) > 10,
        can_submit=bool(preview and audit.lead_auditor_user_id == actor.user_id and can_submit),
        can_review=bool(
            audit.state == "reporting"
            and report
            and report.author_id != actor.user_id
            and not report.review
            and can_review
        ),
    )


@router.get("/versions/{report_id}")
def get_report_version(
    audit_id: UUID, report_id: UUID, db: DB, authenticated: Authenticated
) -> ReportVersion:
    _, audit = _scope(db, authenticated, audit_id)
    report = _report(db, audit, report_id)
    if report is None:
        raise HTTPException(404, "audit report version not found")
    return report


@router.post("", status_code=201, dependencies=[Depends(require_csrf)])
def submit_report(
    audit_id: UUID, body: ReportInput, request: Request, db: DB, authenticated: Authenticated
) -> ReportResult:
    actor, audit = _scope(db, authenticated, audit_id)
    try:
        require_capability(db, "audits.execute", audit.unit_id)
        if audit.lead_auditor_user_id != actor.user_id:
            raise HTTPException(403, "only the lead auditor may submit the report")
        _lock(db, audit)
        require_capability(db, "audits.execute", audit.unit_id)
        report = _report(db, audit, body.id)
        if report is not None:
            if (
                report.source_audit_version,
                report.snapshot_digest,
                report.conclusion,
                report.follow_up,
            ) != (
                body.expected_audit_version,
                body.snapshot_digest,
                body.conclusion,
                body.follow_up,
            ):
                raise HTTPException(409, "the report ID already has different submission content")
            response = ReportResult(
                audit=InternalAuditResponse.model_validate(audit), report=report
            )
            db.rollback()
            return response
        db.execute(
            text("""
INSERT INTO qms_audit_reports
 (id,audit_id,unit_id,tenant_id,source_audit_version,author_id,snapshot_digest,conclusion,follow_up)
VALUES (:id,:audit,:unit,:tenant,:expected_audit_version,:author,
 :snapshot_digest,:conclusion,:follow_up)
"""),
            {**_scope_params(audit), **body.model_dump(), "author": actor.user_id},
        )
        db.refresh(audit)
        report = _report(db, audit, body.id)
        if report is None:
            raise HTTPException(409, "the submitted report could not be confirmed")
        _log(db, actor, audit, report, request, "submit_report", report.conclusion)
        response = ReportResult(audit=InternalAuditResponse.model_validate(audit), report=report)
        db.commit()
        return response
    except DBAPIError as error:
        _db_error(db, error)
        raise
    except Exception:
        db.rollback()
        raise


@router.post("/versions/{report_id}/review", dependencies=[Depends(require_csrf)])
def review_report(
    audit_id: UUID,
    report_id: UUID,
    body: ReviewInput,
    request: Request,
    db: DB,
    authenticated: Authenticated,
) -> ReportResult:
    actor, audit = _scope(db, authenticated, audit_id)
    try:
        require_capability(db, "audits.review", audit.unit_id)
        _lock(db, audit)
        require_capability(db, "audits.review", audit.unit_id)
        report = _report(db, audit, report_id)
        if report is None:
            raise HTTPException(404, "audit report version not found")
        if report.review is not None:
            review = report.review
            if (
                review.reviewer_id,
                review.source_audit_version,
                review.decision,
                review.reason,
            ) != (
                actor.user_id,
                body.expected_audit_version,
                body.decision,
                body.reason,
            ):
                raise HTTPException(409, "the report version already has a review decision")
            response = ReportResult(
                audit=InternalAuditResponse.model_validate(audit), report=report
            )
            db.rollback()
            return response
        db.execute(
            text("""
INSERT INTO qms_audit_report_reviews
 (report_id,audit_id,unit_id,tenant_id,source_audit_version,reviewer_id,decision,reason)
VALUES (:report,:audit,:unit,:tenant,:expected_audit_version,:reviewer,:decision,:reason)
"""),
            {
                **_scope_params(audit),
                **body.model_dump(),
                "report": report_id,
                "reviewer": actor.user_id,
            },
        )
        db.refresh(audit)
        saved = _report(db, audit, report_id)
        if saved is None or saved.review is None:
            raise HTTPException(409, "the review could not be confirmed")
        _log(db, actor, audit, saved, request, body.decision + "_report", body.reason)
        response = ReportResult(audit=InternalAuditResponse.model_validate(audit), report=saved)
        db.commit()
        return response
    except DBAPIError as error:
        _db_error(db, error)
        raise
    except Exception:
        db.rollback()
        raise
