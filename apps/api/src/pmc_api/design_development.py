"""Versioned design and development baselines for approved customer requirements."""

from __future__ import annotations

import json
from datetime import datetime
from typing import Annotated, Literal, get_args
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

from pmc_api.audit_service import record_design_development
from pmc_api.auth import Authenticated, require_csrf
from pmc_api.customer_requirements import approved_source
from pmc_api.database import get_db
from pmc_api.organization_service import OrganizationActor
from pmc_api.qms_access import actor_context, require_capability

router = APIRouter(
    prefix="/customer-requirements/{requirement_id}/designs", tags=["design-development"]
)
DB = Annotated[Session, Depends(get_db)]
Limit = Annotated[int, Query(ge=1, le=25)]
Offset = Annotated[int, Query(ge=0, le=100000)]
Version = Annotated[int, Field(strict=True, ge=1, lt=2147483647)]
CoreTopic = Literal[
    "stages",
    "responsibilities",
    "resources_interfaces",
    "participation_delivery",
    "records",
    "functional_performance",
    "prior_designs",
    "legal_regulatory",
    "standards",
    "failure_consequences",
    "conflicts",
    "input_alignment",
    "handoff",
    "acceptance",
    "safe_use",
]
ChangeTopic = Literal["change_reason", "conformity_impact", "preventive_actions"]
ControlKind = Literal["review", "verification", "validation"]
Status = Literal["draft", "approved", "changes_requested"]
_READ = "design_development.read"
_MANAGE = "design_development.manage"
_APPROVE = "design_development.approve"


def _valid_text(value: str) -> str:
    if any(char == "\x00" or "\ud800" <= char <= "\udfff" for char in value):
        raise ValueError("use valid text")
    return value


Label = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=160),
    AfterValidator(_valid_text),
]
Reference = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=80),
    AfterValidator(_valid_text),
]
Note = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=1200),
    AfterValidator(_valid_text),
]


class Control(BaseModel):
    model_config = ConfigDict(extra="forbid")

    result: Literal["pending", "passed", "failed"]
    evidence: Note | None = None
    actions: Note | None = None

    @model_validator(mode="after")
    def evidence_records_result(self) -> Control:
        if self.result != "pending" and self.evidence is None:
            raise ValueError("completed controls require an evidence reference")
        if self.result == "failed" and self.actions is None:
            raise ValueError("failed controls require findings or actions")
        return self


class DraftFields(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: Label
    source_version: Version
    notes: dict[CoreTopic | ChangeTopic, Note] = Field(default_factory=dict)
    controls: dict[ControlKind, Control] = Field(default_factory=dict)


class NewDesign(DraftFields):
    design_id: UUID
    reference: Reference


class RevisedDesign(DraftFields):
    expected_version: Version


class Decision(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_version: Version
    decision: Literal["approved", "changes_requested"]
    decision_note: Note


class DesignView(DraftFields):
    model_config = ConfigDict(extra="ignore")

    tenant_id: UUID
    unit_id: UUID
    requirement_id: UUID
    design_id: UUID
    row_version: int
    cycle: int
    is_change: bool
    reference: Reference
    status: Status
    decision_note: Note | None
    actor_user_id: UUID
    actor_name: str
    created_at: datetime


class CurrentDesign(DesignView):
    approved_version: int | None
    can_review: bool
    approval_ready: bool = False


class DesignsPage(BaseModel):
    items: list[CurrentDesign]
    has_more: bool
    can_manage: bool
    approved_source_version: int | None


class DesignHistory(BaseModel):
    items: list[DesignView]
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


def _latest(db: Session, key: dict[str, UUID], design_id: UUID) -> DesignView:
    row = (
        db.execute(
            text("""
        SELECT * FROM public.qms_design_versions
        WHERE tenant_id=:tenant AND unit_id=:unit
          AND requirement_id=:requirement AND design_id=:design
        ORDER BY row_version DESC LIMIT 1
    """),
            {**key, "design": design_id},
        )
        .mappings()
        .one_or_none()
    )
    if row is None:
        raise HTTPException(404, "design record not found")
    return DesignView.model_validate(row)


def _complete(record: DesignView, source: int | None) -> bool:
    return (
        record.source_version == source
        and set(get_args(CoreTopic)).issubset(record.notes)
        and (not record.is_change or set(get_args(ChangeTopic)).issubset(record.notes))
        and record.controls.keys() == set(get_args(ControlKind))
        and all(control.result == "passed" for control in record.controls.values())
    )


@router.get("")
def list_designs(
    requirement_id: UUID,
    unit_id: UUID,
    db: DB,
    auth: Authenticated,
    response: Response,
    limit: Limit = 10,
    offset: Offset = 0,
) -> DesignsPage:
    actor = _scope(db, auth, unit_id, response)
    key = _key(actor, unit_id, requirement_id)
    source, _ = approved_source(db, key)
    can_manage, can_approve = db.execute(
        text("""
        SELECT public.qms_has_capability('design_development.manage',:unit),
               public.qms_has_capability('design_development.approve',:unit)
    """),
        key,
    ).one()
    rows = db.execute(
        text("""
        SELECT current.*, approval.row_version AS approved_version,
            :can_approve AND current.status='draft' AND NOT EXISTS (
                SELECT FROM public.qms_design_versions AS contributor
                WHERE contributor.tenant_id=current.tenant_id
                  AND contributor.unit_id=current.unit_id
                  AND contributor.requirement_id=current.requirement_id
                  AND contributor.design_id=current.design_id AND contributor.cycle=current.cycle
                  AND contributor.status='draft' AND contributor.actor_user_id=:actor
            ) AS can_review
        FROM (
            SELECT DISTINCT ON (design_id) * FROM public.qms_design_versions
            WHERE tenant_id=:tenant AND unit_id=:unit AND requirement_id=:requirement
            ORDER BY design_id,row_version DESC
        ) AS current
        LEFT JOIN LATERAL (
            SELECT row_version FROM public.qms_design_versions
            WHERE tenant_id=current.tenant_id AND unit_id=current.unit_id
              AND requirement_id=current.requirement_id AND design_id=current.design_id
              AND status='approved'
            ORDER BY row_version DESC LIMIT 1
        ) AS approval ON true
        ORDER BY current.created_at DESC,current.design_id LIMIT :take OFFSET :skip
    """),
        {**key, "can_approve": bool(can_approve), "take": limit + 1, "skip": offset},
    )
    items = [CurrentDesign.model_validate(row) for row in rows.mappings()]
    for item in items:
        item.approval_ready = item.status == "draft" and _complete(item, source)
    return DesignsPage(
        items=items[:limit],
        has_more=len(items) > limit,
        can_manage=bool(can_manage),
        approved_source_version=source,
    )


@router.get("/{design_id}/versions")
def design_history(
    requirement_id: UUID,
    design_id: UUID,
    unit_id: UUID,
    db: DB,
    auth: Authenticated,
    response: Response,
    limit: Limit = 10,
    offset: Offset = 0,
) -> DesignHistory:
    actor = _scope(db, auth, unit_id, response)
    key = _key(actor, unit_id, requirement_id)
    _latest(db, key, design_id)
    rows = (
        db.execute(
            text("""
        SELECT * FROM public.qms_design_versions
        WHERE tenant_id=:tenant AND unit_id=:unit
          AND requirement_id=:requirement AND design_id=:design
        ORDER BY row_version DESC LIMIT :take OFFSET :skip
    """),
            {**key, "design": design_id, "take": limit + 1, "skip": offset},
        )
        .mappings()
        .all()
    )
    return DesignHistory(
        items=[DesignView.model_validate(row) for row in rows[:limit]], has_more=len(rows) > limit
    )


_INSERT = text("""
INSERT INTO public.qms_design_versions (
    tenant_id,unit_id,requirement_id,design_id,row_version,source_version,status,
    reference,title,notes,controls,decision_note,actor_user_id
) VALUES (
    :tenant,:unit,:requirement,:design,:version,:source_version,:status,:reference,:title,
    CAST(:notes AS jsonb),CAST(:controls AS jsonb),:note,:actor
) RETURNING *
""")


def _save(
    db: Session,
    actor: OrganizationActor,
    request: Request,
    key: dict[str, UUID],
    design_id: UUID,
    version: int,
    reference: str,
    fields: DraftFields,
    status: Status = "draft",
    note: str | None = None,
) -> DesignView:
    action = {
        "approved": "approved",
        "changes_requested": "returned",
        "draft": "created" if version == 1 else "revised",
    }[status]
    try:
        row = (
            db.execute(
                _INSERT,
                {
                    **key,
                    "design": design_id,
                    "version": version,
                    "source_version": fields.source_version,
                    "status": status,
                    "title": fields.title,
                    "reference": reference,
                    "note": note,
                    "notes": json.dumps(fields.notes),
                    "controls": json.dumps(
                        {name: control.model_dump() for name, control in fields.controls.items()}
                    ),
                },
            )
            .mappings()
            .one()
        )
        result = DesignView.model_validate(row)
        record_design_development(
            db,
            action=f"design_development.{action}",
            tenant_id=actor.tenant_id,
            actor_user_id=actor.user_id,
            actor_display_name=actor.display_name,
            actor_role=actor.role,
            resource_id=design_id,
            request_id=request.state.request_id,
            unit_id=key["unit"],
            requirement_id=key["requirement"],
            source_version=fields.source_version,
            row_version=version,
        )
        db.commit()
        return result
    except DBAPIError as exc:
        db.rollback()
        args = getattr(exc.orig, "args", ())
        detail = args[0] if args and isinstance(args[0], dict) else {}
        state = getattr(exc.orig, "sqlstate", None) or detail.get("C")
        if state in {"23503", "23505", "23514"}:
            raise HTTPException(
                409, "the design, approved source or approval conditions changed"
            ) from exc
        if state in {"42501", "P0002"}:
            raise HTTPException(403, "design authorization changed") from exc
        raise


@router.post("", status_code=201, dependencies=[Depends(require_csrf)])
def create(
    requirement_id: UUID,
    unit_id: UUID,
    body: NewDesign,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> DesignView:
    actor = _scope(db, auth, unit_id, response, _MANAGE)
    key = _key(actor, unit_id, requirement_id)
    source, _ = approved_source(db, key)
    if body.source_version != source:
        raise HTTPException(409, "select the current approved customer requirement")
    return _save(db, actor, request, key, body.design_id, 1, body.reference, body)


@router.post("/{design_id}/versions", status_code=201, dependencies=[Depends(require_csrf)])
def revise(
    requirement_id: UUID,
    design_id: UUID,
    unit_id: UUID,
    body: RevisedDesign,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> DesignView:
    actor = _scope(db, auth, unit_id, response, _MANAGE)
    key = _key(actor, unit_id, requirement_id)
    latest = _latest(db, key, design_id)
    if body.expected_version != latest.row_version:
        raise HTTPException(409, "the design version changed")
    return _save(db, actor, request, key, design_id, latest.row_version + 1, latest.reference, body)


@router.post("/{design_id}/decision", status_code=201, dependencies=[Depends(require_csrf)])
def decide(
    requirement_id: UUID,
    design_id: UUID,
    unit_id: UUID,
    body: Decision,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> DesignView:
    actor = _scope(db, auth, unit_id, response, _APPROVE)
    key = _key(actor, unit_id, requirement_id)
    latest = _latest(db, key, design_id)
    if body.expected_version != latest.row_version or latest.status != "draft":
        raise HTTPException(409, "the design draft is no longer current")
    return _save(
        db,
        actor,
        request,
        key,
        design_id,
        latest.row_version + 1,
        latest.reference,
        latest,
        body.decision,
        body.decision_note,
    )
