"""Ordinary delivery release against a specific approved customer requirement."""

from __future__ import annotations

import json
from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    model_validator,
)
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from pmc_api.audit_service import record_operational_release
from pmc_api.auth import Authenticated, require_csrf
from pmc_api.database import get_db
from pmc_api.organization_service import OrganizationActor
from pmc_api.qms_access import actor_context, require_capability

router = APIRouter(
    prefix="/customer-requirements/{requirement_id}/releases", tags=["product-releases"]
)
DB = Annotated[Session, Depends(get_db)]
Limit = Annotated[int, Query(ge=1, le=25)]
Offset = Annotated[int, Query(ge=0, le=100000)]
VersionNumber = Annotated[int, Field(strict=True, ge=1, lt=2147483647)]
Reply = Literal["authorized", "cancelled"]
_READ = "product_releases.read"
_MANAGE = "product_releases.manage"
_AUTHORIZE = "product_releases.authorize"


def _valid_text(value: str) -> str:
    if any(char == "\x00" or "\ud800" <= char <= "\udfff" for char in value):
        raise ValueError("use valid text")
    return value


Label = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=160),
    AfterValidator(_valid_text),
]
CheckText = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=500),
    AfterValidator(_valid_text),
]
Note = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=1200),
    AfterValidator(_valid_text),
]


class AcceptanceCheck(BaseModel):
    model_config = ConfigDict(extra="forbid")

    stage: Label
    criterion: CheckText
    result: Literal["pending", "passed", "failed"]
    evidence: CheckText | None = None

    @model_validator(mode="after")
    def observed_result_requires_evidence(self) -> AcceptanceCheck:
        if self.result != "pending" and self.evidence is None:
            raise ValueError("record evidence for a completed check")
        return self


class Plan(BaseModel):
    model_config = ConfigDict(extra="forbid")

    delivery_reference: Label
    delivery_scope: Note
    checks: Annotated[list[AcceptanceCheck], Field(min_length=1, max_length=20)]


class CreatePlan(Plan):
    release_id: UUID
    source_version: VersionNumber


class RevisePlan(Plan):
    expected_version: VersionNumber


class Decision(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_version: VersionNumber
    decision: Reply
    decision_note: Note


class ReleaseView(Plan):
    model_config = ConfigDict(extra="ignore")

    tenant_id: UUID
    unit_id: UUID
    requirement_id: UUID
    release_id: UUID
    row_version: int
    source_version: int
    status: Literal["draft", "authorized", "cancelled"]
    decision_note: Note | None
    actor_user_id: UUID
    actor_name: str
    created_at: datetime


class CurrentRelease(ReleaseView):
    can_authorize: bool


class ReleasePage(BaseModel):
    items: list[CurrentRelease]
    has_more: bool
    can_manage: bool
    approved_version: int | None
    approved_source_communicated: bool


class ReleaseHistory(BaseModel):
    items: list[ReleaseView]
    has_more: bool


def _scope(
    db: Session,
    auth: Authenticated,
    unit: UUID,
    response: Response,
    capability: str = _READ,
) -> OrganizationActor:
    actor = actor_context(db, auth)
    require_capability(db, "customer_requirements.read", unit)
    require_capability(db, _READ, unit)
    if capability != _READ:
        require_capability(db, capability, unit)
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["X-Tenant-ID"] = str(actor.tenant_id)
    return actor


def _key(actor: OrganizationActor, unit: UUID, requirement: UUID) -> dict[str, UUID]:
    return {
        "tenant": actor.tenant_id,
        "unit": unit,
        "actor": actor.user_id,
        "requirement": requirement,
    }


def _source(db: Session, key: dict[str, UUID]) -> tuple[int | None, bool]:
    row = db.execute(
        text("""
        SELECT source.row_version, source.cycle=1 OR EXISTS (
            SELECT FROM public.qms_customer_requirement_communications AS message
            WHERE message.tenant_id=source.tenant_id AND message.unit_id=source.unit_id
              AND message.requirement_id=source.requirement_id
              AND message.version=source.row_version AND message.kind='changes_distributed'
        ) AS communicated
        FROM public.qms_customer_requirement_versions AS source
        WHERE source.tenant_id=:tenant AND source.unit_id=:unit
          AND source.requirement_id=:requirement AND source.status='approved'
        ORDER BY source.row_version DESC LIMIT 1
    """),
        key,
    ).one_or_none()
    if row is not None:
        return int(row.row_version), bool(row.communicated)
    if not db.scalar(
        text("""
        SELECT EXISTS(SELECT FROM public.qms_customer_requirement_versions
            WHERE tenant_id=:tenant AND unit_id=:unit AND requirement_id=:requirement)
    """),
        key,
    ):
        raise HTTPException(404, "customer requirement not found")
    return None, False


def _latest(db: Session, key: dict[str, UUID], release_id: UUID) -> ReleaseView:
    row = (
        db.execute(
            text("""
        SELECT * FROM public.qms_operational_release_versions
        WHERE tenant_id=:tenant AND unit_id=:unit AND requirement_id=:requirement
          AND release_id=:release
        ORDER BY row_version DESC LIMIT 1
    """),
            {**key, "release": release_id},
        )
        .mappings()
        .one_or_none()
    )
    if row is None:
        raise HTTPException(404, "delivery release not found")
    return ReleaseView.model_validate(row)


@router.get("")
def list_releases(
    requirement_id: UUID,
    unit_id: UUID,
    db: DB,
    auth: Authenticated,
    response: Response,
    limit: Limit = 10,
    offset: Offset = 0,
) -> ReleasePage:
    actor = _scope(db, auth, unit_id, response)
    key = _key(actor, unit_id, requirement_id)
    approved, communicated = _source(db, key)
    can_manage, can_authorize = db.execute(
        text("""
        SELECT public.qms_has_capability('product_releases.manage', :unit),
               public.qms_has_capability('product_releases.authorize', :unit)
    """),
        key,
    ).one()
    rows = db.execute(
        text("""
        SELECT current.*, :eligible AND current.status='draft' AND NOT EXISTS (
            SELECT FROM public.qms_operational_release_versions AS drafted
            WHERE drafted.tenant_id=current.tenant_id AND drafted.unit_id=current.unit_id
              AND drafted.requirement_id=current.requirement_id
              AND drafted.release_id=current.release_id AND drafted.status='draft'
              AND drafted.actor_user_id=:actor
        ) AS can_authorize
        FROM (
            SELECT DISTINCT ON (release_id) * FROM public.qms_operational_release_versions
            WHERE tenant_id=:tenant AND unit_id=:unit AND requirement_id=:requirement
            ORDER BY release_id,row_version DESC
        ) AS current
        ORDER BY current.created_at DESC,current.release_id LIMIT :take OFFSET :skip
    """),
        {
            **key,
            "eligible": bool(can_authorize) and communicated,
            "take": limit + 1,
            "skip": offset,
        },
    )
    items = [CurrentRelease.model_validate(row) for row in rows.mappings()]
    for item in items:
        item.can_authorize = (
            item.can_authorize
            and item.source_version == approved
            and all(check.result == "passed" for check in item.checks)
        )
    return ReleasePage(
        items=items[:limit],
        has_more=len(items) > limit,
        can_manage=bool(can_manage),
        approved_version=approved,
        approved_source_communicated=communicated,
    )


@router.get("/{release_id}/versions")
def release_history(
    requirement_id: UUID,
    release_id: UUID,
    unit_id: UUID,
    db: DB,
    auth: Authenticated,
    response: Response,
    limit: Limit = 10,
    offset: Offset = 0,
) -> ReleaseHistory:
    actor = _scope(db, auth, unit_id, response)
    key = _key(actor, unit_id, requirement_id)
    _latest(db, key, release_id)
    rows = (
        db.execute(
            text("""
        SELECT * FROM public.qms_operational_release_versions
        WHERE tenant_id=:tenant AND unit_id=:unit AND requirement_id=:requirement
          AND release_id=:release
        ORDER BY row_version DESC LIMIT :take OFFSET :skip
    """),
            {**key, "release": release_id, "take": limit + 1, "skip": offset},
        )
        .mappings()
        .all()
    )
    return ReleaseHistory(
        items=[ReleaseView.model_validate(row) for row in rows[:limit]], has_more=len(rows) > limit
    )


_INSERT = text("""
INSERT INTO public.qms_operational_release_versions (
    tenant_id,unit_id,requirement_id,release_id,row_version,source_version,status,
    delivery_reference,delivery_scope,checks,decision_note,actor_user_id
) VALUES (
    :tenant,:unit,:requirement,:release,:version,:source_version,:status,
    :delivery_reference,:delivery_scope,CAST(:checks AS jsonb),:note,:actor
) RETURNING *
""")


def _save(
    db: Session,
    actor: OrganizationActor,
    request: Request,
    key: dict[str, UUID],
    release_id: UUID,
    release_version: int,
    source_version: int,
    plan: Plan,
    action: Literal["created", "revised", "authorized", "cancelled"],
    note: str | None = None,
) -> ReleaseView:
    try:
        row = (
            db.execute(
                _INSERT,
                {
                    **key,
                    "release": release_id,
                    "version": release_version,
                    "source_version": source_version,
                    "status": action if action in {"authorized", "cancelled"} else "draft",
                    "delivery_reference": plan.delivery_reference,
                    "delivery_scope": plan.delivery_scope,
                    "checks": json.dumps([check.model_dump() for check in plan.checks]),
                    "note": note,
                },
            )
            .mappings()
            .one()
        )
        result = ReleaseView.model_validate(row)
        record_operational_release(
            db,
            action=f"product_release.{action}",
            tenant_id=actor.tenant_id,
            actor_user_id=actor.user_id,
            actor_display_name=actor.display_name,
            actor_role=actor.role,
            resource_id=release_id,
            request_id=request.state.request_id,
            unit_id=key["unit"],
            requirement_id=key["requirement"],
            source_version=source_version,
            row_version=release_version,
        )
        db.commit()
        return result
    except DBAPIError as exc:
        db.rollback()
        args = getattr(exc.orig, "args", ())
        detail = args[0] if args and isinstance(args[0], dict) else {}
        code = getattr(exc.orig, "sqlstate", None) or detail.get("C")
        if code in {"23503", "23505", "23514"}:
            raise HTTPException(
                409, "release version, approved requirement or release conditions changed"
            ) from exc
        if code in {"42501", "P0002"}:
            raise HTTPException(403, "product release authorization changed") from exc
        raise


@router.post("", status_code=201, dependencies=[Depends(require_csrf)])
def create(
    requirement_id: UUID,
    unit_id: UUID,
    body: CreatePlan,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> ReleaseView:
    actor = _scope(db, auth, unit_id, response, _MANAGE)
    key = _key(actor, unit_id, requirement_id)
    approved, _ = _source(db, key)
    if approved != body.source_version:
        raise HTTPException(409, "select the current approved customer requirement")
    return _save(db, actor, request, key, body.release_id, 1, body.source_version, body, "created")


@router.post("/{release_id}/versions", status_code=201, dependencies=[Depends(require_csrf)])
def revise(
    requirement_id: UUID,
    release_id: UUID,
    unit_id: UUID,
    body: RevisePlan,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> ReleaseView:
    actor = _scope(db, auth, unit_id, response, _MANAGE)
    key = _key(actor, unit_id, requirement_id)
    latest = _latest(db, key, release_id)
    if latest.status != "draft" or latest.row_version != body.expected_version:
        raise HTTPException(409, "the release draft is no longer current")
    return _save(
        db,
        actor,
        request,
        key,
        release_id,
        latest.row_version + 1,
        latest.source_version,
        body,
        "revised",
    )


@router.post("/{release_id}/decision", status_code=201, dependencies=[Depends(require_csrf)])
def decide(
    requirement_id: UUID,
    release_id: UUID,
    unit_id: UUID,
    body: Decision,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> ReleaseView:
    actor = _scope(
        db, auth, unit_id, response, _AUTHORIZE if body.decision == "authorized" else _MANAGE
    )
    key = _key(actor, unit_id, requirement_id)
    latest = _latest(db, key, release_id)
    if latest.status != "draft" or latest.row_version != body.expected_version:
        raise HTTPException(409, "the release draft is no longer current")
    return _save(
        db,
        actor,
        request,
        key,
        release_id,
        latest.row_version + 1,
        latest.source_version,
        latest,
        body.decision,
        body.decision_note,
    )
