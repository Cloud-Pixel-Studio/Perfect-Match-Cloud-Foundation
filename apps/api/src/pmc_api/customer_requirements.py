"""Capture, review and communicate customer requirements by organizational unit."""

from __future__ import annotations

import json
from datetime import UTC, date, datetime
from typing import Annotated, Literal, TypeVar, get_args
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import TextClause, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from pmc_api.audit_service import record_customer_requirement
from pmc_api.auth import Authenticated, require_csrf
from pmc_api.database import get_db
from pmc_api.organization_service import OrganizationActor
from pmc_api.qms_access import actor_context, require_capability

router = APIRouter(prefix="/customer-requirements", tags=["customer-requirements"])
DB = Annotated[Session, Depends(get_db)]
Limit = Annotated[int, Query(ge=1, le=25)]
Offset = Annotated[int, Query(ge=0, le=100000)]
VersionNumber = Annotated[int, Field(strict=True, ge=1, lt=2147483647)]
RequirementTopic = Literal["customer", "intended_use", "organization", "regulatory", "differences"]
CommunicationKind = Literal[
    "product_information",
    "inquiry_contract_order",
    "feedback_complaint",
    "customer_property",
    "contingency",
    "requirements_confirmation",
    "changes_distributed",
]


def _valid_text(value: str) -> str:
    if any(char == "\x00" or "\ud800" <= char <= "\udfff" for char in value):
        raise ValueError("use valid text")
    return value


Label = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=160),
    AfterValidator(_valid_text),
]
Note = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=1200),
    AfterValidator(_valid_text),
]


class Requirement(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: Label
    customer_name: Label
    offering: Label
    source_type: Literal["written", "verbal"]
    source_reference: Label | None = None
    requirements: dict[RequirementTopic, Note] = Field(default_factory=dict)
    feasibility: Note | None = None
    change_reason: Note | None = None
    document_updates: Note | None = None


class NewRequirement(Requirement):
    requirement_id: UUID


class RevisedRequirement(Requirement):
    expected_version: VersionNumber


class Decision(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_version: VersionNumber
    decision: Literal["approved", "changes_requested"]
    review_note: Note


class RequirementView(Requirement):
    model_config = ConfigDict(extra="ignore")

    tenant_id: UUID
    unit_id: UUID
    requirement_id: UUID
    row_version: int
    cycle: int
    status: Literal["draft", "approved", "changes_requested"]
    actor_user_id: UUID
    actor_name: str
    created_at: datetime
    review_note: str | None


class RequirementSummary(RequirementView):
    approved_version: int | None
    approved_cycle: int | None
    distribution_recorded: bool
    can_decide: bool
    approval_ready: bool = False


class RequirementPage(BaseModel):
    items: list[RequirementSummary]
    has_more: bool
    can_manage: bool
    can_read_releases: bool
    can_read_designs: bool


class VersionPage(BaseModel):
    items: list[RequirementView]
    has_more: bool


class CommunicationInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: UUID
    version: VersionNumber
    kind: CommunicationKind
    occurred_on: date
    channel: Annotated[
        str,
        StringConstraints(strip_whitespace=True, min_length=1, max_length=80),
        AfterValidator(_valid_text),
    ]
    counterpart: Label
    reference: Label
    summary: Note


class CommunicationView(CommunicationInput):
    model_config = ConfigDict(extra="ignore")

    tenant_id: UUID
    unit_id: UUID
    requirement_id: UUID
    actor_name: str
    created_at: datetime


class CommunicationPage(BaseModel):
    items: list[CommunicationView]
    has_more: bool


_READ = "customer_requirements.read"
_MANAGE = "customer_requirements.manage"
_REVIEW = "customer_requirements.review"


def _scope(
    db: Session,
    auth: Authenticated,
    unit: UUID,
    response: Response,
    capability: str = _READ,
) -> OrganizationActor:
    actor = actor_context(db, auth)
    require_capability(db, _READ, unit)
    if capability != _READ:
        require_capability(db, capability, unit)
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["X-Tenant-ID"] = str(actor.tenant_id)
    return actor


def _params(
    actor: OrganizationActor, unit: UUID, identifier: UUID | None = None
) -> dict[str, UUID | None]:
    return {
        "tenant": actor.tenant_id,
        "unit": unit,
        "actor": actor.user_id,
        "requirement": identifier,
    }


def approved_source(db: Session, key: dict[str, UUID]) -> tuple[int | None, bool]:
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


def _latest(db: Session, actor: OrganizationActor, unit: UUID, identifier: UUID) -> RequirementView:
    row = (
        db.execute(
            text("""
        SELECT * FROM public.qms_customer_requirement_versions
        WHERE tenant_id=:tenant AND unit_id=:unit AND requirement_id=:requirement
        ORDER BY row_version DESC LIMIT 1
    """),
            _params(actor, unit, identifier),
        )
        .mappings()
        .one_or_none()
    )
    if row is None:
        raise HTTPException(404, "customer requirement not found")
    return RequirementView.model_validate(row)


def _approval_complete(snapshot: RequirementView, confirmed: bool) -> bool:
    return (
        snapshot.requirements.keys() == set(get_args(RequirementTopic))
        and snapshot.feasibility is not None
        and (snapshot.cycle == 1 or bool(snapshot.change_reason and snapshot.document_updates))
        and (bool(snapshot.source_reference) if snapshot.source_type == "written" else confirmed)
    )


@router.get("")
def list_requirements(
    unit_id: UUID,
    db: DB,
    auth: Authenticated,
    response: Response,
    limit: Limit = 10,
    offset: Offset = 0,
) -> RequirementPage:
    actor = _scope(db, auth, unit_id, response)
    can_manage, can_review, can_read_releases, can_read_designs = db.execute(
        text("""
        SELECT public.qms_has_capability('customer_requirements.manage', :unit),
               public.qms_has_capability('customer_requirements.review', :unit),
               public.qms_has_capability('product_releases.read', :unit),
               public.qms_has_capability('design_development.read', :unit)
    """),
        {"unit": unit_id},
    ).one()
    rows = db.execute(
        text("""
        SELECT current.*, effective.row_version AS approved_version,
            effective.cycle AS approved_cycle,
            :can_review AND current.status='draft' AND NOT EXISTS (
                SELECT FROM public.qms_customer_requirement_versions AS drafted
                WHERE drafted.tenant_id=current.tenant_id AND drafted.unit_id=current.unit_id
                  AND drafted.requirement_id=current.requirement_id AND drafted.cycle=current.cycle
                  AND drafted.status='draft' AND drafted.actor_user_id=:actor
            ) AS can_decide,
            EXISTS (
                SELECT FROM public.qms_customer_requirement_communications AS logged
                WHERE logged.tenant_id=current.tenant_id AND logged.unit_id=current.unit_id
                  AND logged.requirement_id=current.requirement_id
                  AND logged.version=current.row_version AND logged.kind='requirements_confirmation'
            ) AS confirmed,
            EXISTS (
                SELECT FROM public.qms_customer_requirement_communications AS logged
                WHERE logged.tenant_id=current.tenant_id AND logged.unit_id=current.unit_id
                  AND logged.requirement_id=current.requirement_id
                  AND logged.version=effective.row_version AND logged.kind='changes_distributed'
            ) AS distribution_recorded
        FROM (
            SELECT DISTINCT ON (requirement_id) * FROM public.qms_customer_requirement_versions
            WHERE tenant_id=:tenant AND unit_id=:unit ORDER BY requirement_id, row_version DESC
        ) AS current
        LEFT JOIN LATERAL (
            SELECT row_version, cycle FROM public.qms_customer_requirement_versions
            WHERE tenant_id=current.tenant_id AND unit_id=current.unit_id
              AND requirement_id=current.requirement_id AND status='approved'
            ORDER BY row_version DESC LIMIT 1
        ) AS effective ON true
        ORDER BY current.created_at DESC, current.requirement_id
        LIMIT :take OFFSET :skip
    """),
        {**_params(actor, unit_id), "can_review": can_review, "take": limit + 1, "skip": offset},
    )
    items = []
    for row in rows.mappings():
        item = RequirementSummary.model_validate(row)
        item.approval_ready = item.status == "draft" and _approval_complete(
            item, bool(row["confirmed"])
        )
        items.append(item)
    return RequirementPage(
        items=items[:limit],
        has_more=len(items) > limit,
        can_manage=bool(can_manage),
        can_read_releases=bool(can_read_releases),
        can_read_designs=bool(can_read_designs),
    )


@router.get("/{requirement_id}/versions")
def versions(
    requirement_id: UUID,
    unit_id: UUID,
    db: DB,
    auth: Authenticated,
    response: Response,
    limit: Limit = 10,
    offset: Offset = 0,
) -> VersionPage:
    actor = _scope(db, auth, unit_id, response)
    _latest(db, actor, unit_id, requirement_id)
    rows = (
        db.execute(
            text("""
        SELECT * FROM public.qms_customer_requirement_versions
        WHERE tenant_id=:tenant AND unit_id=:unit AND requirement_id=:requirement
        ORDER BY row_version DESC LIMIT :take OFFSET :skip
    """),
            {**_params(actor, unit_id, requirement_id), "take": limit + 1, "skip": offset},
        )
        .mappings()
        .all()
    )
    return VersionPage(
        items=[RequirementView.model_validate(row) for row in rows[:limit]],
        has_more=len(rows) > limit,
    )


@router.get("/{requirement_id}/communications")
def communications(
    requirement_id: UUID,
    unit_id: UUID,
    db: DB,
    auth: Authenticated,
    response: Response,
    limit: Limit = 10,
    offset: Offset = 0,
) -> CommunicationPage:
    actor = _scope(db, auth, unit_id, response)
    _latest(db, actor, unit_id, requirement_id)
    rows = (
        db.execute(
            text("""
        SELECT * FROM public.qms_customer_requirement_communications
        WHERE tenant_id=:tenant AND unit_id=:unit AND requirement_id=:requirement
        ORDER BY occurred_on DESC, created_at DESC, id LIMIT :take OFFSET :skip
    """),
            {**_params(actor, unit_id, requirement_id), "take": limit + 1, "skip": offset},
        )
        .mappings()
        .all()
    )
    return CommunicationPage(
        items=[CommunicationView.model_validate(row) for row in rows[:limit]],
        has_more=len(rows) > limit,
    )


_INSERT_VERSION = text("""
INSERT INTO public.qms_customer_requirement_versions (
    tenant_id, unit_id, requirement_id, row_version, status, title, customer_name, offering,
    source_type, source_reference, requirements, feasibility, change_reason, document_updates,
    review_note, actor_user_id
) VALUES (
    :tenant, :unit, :requirement, :version, :status, :title, :customer_name, :offering,
    :source_type, :source_reference, CAST(:requirements AS jsonb), :feasibility, :change_reason,
    :document_updates, :review_note, :actor
) RETURNING *
""")
_INSERT_COMMUNICATION = text("""
INSERT INTO public.qms_customer_requirement_communications (
    tenant_id, unit_id, requirement_id, id, version, kind, occurred_on, channel,
    counterpart, reference, summary, actor_user_id
) VALUES (
    :tenant, :unit, :requirement, :id, :version, :kind, :occurred_on, :channel,
    :counterpart, :reference, :summary, :actor
) ON CONFLICT (tenant_id, unit_id, requirement_id, id) DO NOTHING
RETURNING *
""")
Resource = TypeVar("Resource", bound=BaseModel)


def _persist(  # noqa: UP047 -- CI scanner syntax.
    db: Session,
    actor: OrganizationActor,
    request: Request,
    unit: UUID,
    identifier: UUID,
    action: str,
    statement: TextClause,
    params: dict[str, object],
    model: type[Resource],
) -> Resource:
    try:
        row = (
            db.execute(statement, {**_params(actor, unit, identifier), **params})
            .mappings()
            .one_or_none()
        )
        if row is None:
            existing = (
                db.execute(
                    text("""
                SELECT * FROM public.qms_customer_requirement_communications
                WHERE tenant_id=:tenant AND unit_id=:unit AND requirement_id=:requirement AND id=:id
            """),
                    {**_params(actor, unit, identifier), "id": params["id"]},
                )
                .mappings()
                .one_or_none()
            )
            if (
                existing is None
                or existing["actor_user_id"] != actor.user_id
                or any(existing[key] != value for key, value in params.items())
            ):
                raise HTTPException(409, "communication identifier is already in use")
            return model.model_validate(existing)
        result = model.model_validate(row)
        record_customer_requirement(
            db,
            action=f"customer_requirement.{action}",
            tenant_id=actor.tenant_id,
            actor_user_id=actor.user_id,
            actor_display_name=actor.display_name,
            actor_role=actor.role,
            resource_id=identifier,
            request_id=request.state.request_id,
            unit_id=unit,
            row_version=int(row["row_version"] if "row_version" in row else row["version"]),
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
                409, "the requirement version, permissions or review checks changed"
            ) from exc
        if state in {"42501", "P0002"}:
            raise HTTPException(403, "customer requirement authorization changed") from exc
        raise


def _write_version(
    db: Session,
    actor: OrganizationActor,
    request: Request,
    unit: UUID,
    identifier: UUID,
    version: int,
    action: str,
    payload: Requirement,
    status: str = "draft",
    note: str | None = None,
) -> RequirementView:
    fields = {key: getattr(payload, key) for key in Requirement.model_fields}
    return _persist(
        db,
        actor,
        request,
        unit,
        identifier,
        action,
        _INSERT_VERSION,
        {
            **fields,
            "requirements": json.dumps(payload.requirements),
            "version": version,
            "status": status,
            "review_note": note,
        },
        RequirementView,
    )


@router.post("", status_code=201, dependencies=[Depends(require_csrf)])
def create(
    unit_id: UUID,
    body: NewRequirement,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> RequirementView:
    actor = _scope(db, auth, unit_id, response, _MANAGE)
    return _write_version(db, actor, request, unit_id, body.requirement_id, 1, "created", body)


@router.post("/{requirement_id}/versions", status_code=201, dependencies=[Depends(require_csrf)])
def revise(
    requirement_id: UUID,
    unit_id: UUID,
    body: RevisedRequirement,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> RequirementView:
    actor = _scope(db, auth, unit_id, response, _MANAGE)
    latest = _latest(db, actor, unit_id, requirement_id)
    if latest.row_version != body.expected_version:
        raise HTTPException(409, "the requirement version changed")
    return _write_version(
        db,
        actor,
        request,
        unit_id,
        requirement_id,
        body.expected_version + 1,
        "revised",
        body,
    )


@router.post("/{requirement_id}/decision", status_code=201, dependencies=[Depends(require_csrf)])
def decide(
    requirement_id: UUID,
    unit_id: UUID,
    body: Decision,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> RequirementView:
    actor = _scope(db, auth, unit_id, response, _REVIEW)
    latest = _latest(db, actor, unit_id, requirement_id)
    if latest.row_version != body.expected_version or latest.status != "draft":
        raise HTTPException(409, "the draft is no longer current")
    return _write_version(
        db,
        actor,
        request,
        unit_id,
        requirement_id,
        body.expected_version + 1,
        "approved" if body.decision == "approved" else "returned",
        latest,
        body.decision,
        body.review_note,
    )


@router.post(
    "/{requirement_id}/communications",
    status_code=201,
    dependencies=[Depends(require_csrf)],
)
def record_communication(
    requirement_id: UUID,
    unit_id: UUID,
    body: CommunicationInput,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> CommunicationView:
    actor = _scope(db, auth, unit_id, response, _MANAGE)
    _latest(db, actor, unit_id, requirement_id)
    if body.occurred_on > datetime.now(UTC).date():
        raise HTTPException(422, "communication date cannot be in the future")
    return _persist(
        db,
        actor,
        request,
        unit_id,
        requirement_id,
        "communication_recorded",
        _INSERT_COMMUNICATION,
        body.model_dump(),
        CommunicationView,
    )
