"""Prepare and approve management review minutes for a single organizational unit."""

from __future__ import annotations

import json
from datetime import UTC, date, datetime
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

from pmc_api.audit_service import record_management_review
from pmc_api.auth import Authenticated, require_csrf
from pmc_api.database import get_db
from pmc_api.organization_service import OrganizationActor
from pmc_api.qms_access import actor_context, require_capability

router = APIRouter(prefix="/management-reviews", tags=["management-reviews"])
DB = Annotated[Session, Depends(get_db)]
Limit = Annotated[int, Query(ge=1, le=25)]
Offset = Annotated[int, Query(ge=0, le=100000)]
Input = Literal[
    "previous_actions",
    "context_changes",
    "interested_parties",
    "corrective_actions",
    "measurements",
    "audit_results",
    "customer_feedback",
    "quality_objectives",
    "process_and_conformity",
    "external_providers",
    "improvement_opportunities",
    "resource_adequacy",
    "risk_action_effectiveness",
    "opportunity_action_effectiveness",
]
Result = Literal["improvements", "system_changes", "resource_needs"]


def _valid_text(value: str) -> str:
    if any(char == "\x00" or "\ud800" <= char <= "\udfff" for char in value):
        raise ValueError("use valid text")
    return value


Note = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=1200),
    AfterValidator(_valid_text),
]
Title = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=160),
    AfterValidator(_valid_text),
]


class Minutes(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: Title
    meeting_on: date
    next_review_on: date | None = None
    attendees: Note | None = None
    conclusion: Note | None = None
    inputs: dict[Input, Note] = Field(default_factory=dict)
    results: dict[Result, Note] = Field(default_factory=dict)

    @model_validator(mode="after")
    def valid_dates(self) -> Minutes:
        if self.next_review_on is not None and self.next_review_on <= self.meeting_on:
            raise ValueError("the next review must be after this meeting")
        return self

    def ready(self) -> bool:
        return (
            self.meeting_on <= datetime.now(UTC).date()
            and self.next_review_on is not None
            and self.attendees is not None
            and self.conclusion is not None
            and self.inputs.keys() == set(get_args(Input))
            and self.results.keys() == set(get_args(Result))
        )


class NewMinutes(Minutes):
    review_id: UUID


class ApproveMinutes(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_version: Annotated[int, Field(strict=True, ge=1, lt=2147483647)]


class RevisedMinutes(Minutes, ApproveMinutes):
    pass


class ReviewView(Minutes):
    model_config = ConfigDict(extra="ignore")

    review_id: UUID
    tenant_id: UUID
    unit_id: UUID
    row_version: int
    status: Literal["draft", "approved"]
    actor_user_id: UUID
    actor_name: str
    created_at: datetime
    can_approve: bool = False


class ReviewPage(BaseModel):
    items: list[ReviewView]
    has_more: bool
    can_manage: bool
    can_review: bool


def _actor(db: Session, auth: Authenticated, unit: UUID, response: Response) -> OrganizationActor:
    actor = actor_context(db, auth)
    require_capability(db, "context.read", unit)
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["X-Tenant-ID"] = str(actor.tenant_id)
    return actor


def _scope(actor: OrganizationActor, unit: UUID) -> dict[str, UUID]:
    return {"tenant": actor.tenant_id, "unit": unit, "actor": actor.user_id}


def _latest(db: Session, actor: OrganizationActor, unit: UUID, review_id: UUID) -> ReviewView:
    row = (
        db.execute(
            text("""
        SELECT * FROM public.qms_management_review_versions
        WHERE tenant_id=:tenant AND unit_id=:unit AND review_id=:review
        ORDER BY row_version DESC LIMIT 1
    """),
            {**_scope(actor, unit), "review": review_id},
        )
        .mappings()
        .one_or_none()
    )
    if row is None:
        raise HTTPException(404, "management review not found")
    return ReviewView.model_validate(row)


def _permissions(db: Session, unit: UUID) -> tuple[bool, bool]:
    can_manage, can_review = db.execute(
        text("""
        SELECT public.qms_has_capability('context.manage', :unit),
               public.qms_has_capability('context.review', :unit)
    """),
        {"unit": unit},
    ).one()
    return bool(can_manage), bool(can_review)


@router.get("")
def list_reviews(
    unit_id: UUID,
    db: DB,
    auth: Authenticated,
    response: Response,
    limit: Limit = 10,
    offset: Offset = 0,
) -> ReviewPage:
    actor = _actor(db, auth, unit_id, response)
    can_manage, can_review = _permissions(db, unit_id)
    rows = db.execute(
        text("""
        SELECT current.*, :can_review AND current.status = 'draft' AND NOT EXISTS (
            SELECT FROM public.qms_management_review_versions AS contribution
            WHERE contribution.tenant_id=current.tenant_id
              AND contribution.unit_id=current.unit_id
              AND contribution.review_id=current.review_id
              AND contribution.actor_user_id=:actor
        ) AS can_approve
        FROM (
            SELECT DISTINCT ON (review_id) *
            FROM public.qms_management_review_versions
            WHERE tenant_id=:tenant AND unit_id=:unit
            ORDER BY review_id, row_version DESC
        ) AS current
        ORDER BY meeting_on DESC, review_id
        LIMIT :take OFFSET :skip
    """),
        {**_scope(actor, unit_id), "can_review": can_review, "take": limit + 1, "skip": offset},
    )
    items = [ReviewView.model_validate(row) for row in rows.mappings()]
    for item in items:
        item.can_approve = item.can_approve and item.ready()
    return ReviewPage(
        items=items[:limit],
        has_more=len(items) > limit,
        can_manage=can_manage,
        can_review=can_review,
    )


@router.get("/{review_id}/versions")
def versions(
    review_id: UUID,
    unit_id: UUID,
    db: DB,
    auth: Authenticated,
    response: Response,
    limit: Limit = 10,
    offset: Offset = 0,
) -> ReviewPage:
    actor = _actor(db, auth, unit_id, response)
    _latest(db, actor, unit_id, review_id)
    can_manage, can_review = _permissions(db, unit_id)
    rows = (
        db.execute(
            text("""
        SELECT * FROM public.qms_management_review_versions
        WHERE tenant_id=:tenant AND unit_id=:unit AND review_id=:review
        ORDER BY row_version DESC LIMIT :take OFFSET :skip
    """),
            {**_scope(actor, unit_id), "review": review_id, "take": limit + 1, "skip": offset},
        )
        .mappings()
        .all()
    )
    return ReviewPage(
        items=[ReviewView.model_validate(row) for row in rows[:limit]],
        has_more=len(rows) > limit,
        can_manage=can_manage,
        can_review=can_review,
    )


_INSERT = text("""
    INSERT INTO public.qms_management_review_versions
        (tenant_id, unit_id, review_id, row_version, status, title, meeting_on, next_review_on,
         attendees, conclusion, inputs, results, actor_user_id)
    VALUES
        (:tenant, :unit, :review, :version, :status, :title, :meeting_on, :next_review_on,
         :attendees, :conclusion, CAST(:inputs AS jsonb), CAST(:results AS jsonb), :actor)
    RETURNING *
""")


def _save(
    db: Session,
    actor: OrganizationActor,
    request: Request,
    unit: UUID,
    review_id: UUID,
    version: int,
    action: Literal["created", "revised", "approved"],
    minutes: Minutes,
) -> ReviewView:
    try:
        row = (
            db.execute(
                _INSERT,
                {
                    **_scope(actor, unit),
                    "review": review_id,
                    "version": version,
                    "status": "approved" if action == "approved" else "draft",
                    "title": minutes.title,
                    "meeting_on": minutes.meeting_on,
                    "next_review_on": minutes.next_review_on,
                    "attendees": minutes.attendees,
                    "conclusion": minutes.conclusion,
                    "inputs": json.dumps(minutes.inputs),
                    "results": json.dumps(minutes.results),
                },
            )
            .mappings()
            .one()
        )
        result = ReviewView.model_validate(row)
        record_management_review(
            db,
            action=f"management_review.{action}",
            tenant_id=actor.tenant_id,
            actor_user_id=actor.user_id,
            actor_display_name=actor.display_name,
            actor_role=actor.role,
            resource_id=review_id,
            request_id=request.state.request_id,
            unit_id=unit,
            row_version=version,
        )
        db.commit()
        return result
    except DBAPIError as exc:
        db.rollback()
        args = getattr(exc.orig, "args", ())
        detail = args[0] if args and isinstance(args[0], dict) else {}
        state = getattr(exc.orig, "sqlstate", None) or detail.get("C")
        if state in {"23505", "23514"}:
            raise HTTPException(
                409, "the management review or approval eligibility changed"
            ) from exc
        if state in {"42501", "P0002"}:
            raise HTTPException(403, "management review authorization changed") from exc
        raise


@router.post("", status_code=201, dependencies=[Depends(require_csrf)])
def create(
    unit_id: UUID,
    body: NewMinutes,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> ReviewView:
    actor = _actor(db, auth, unit_id, response)
    require_capability(db, "context.manage", unit_id)
    return _save(db, actor, request, unit_id, body.review_id, 1, "created", body)


@router.post("/{review_id}/versions", status_code=201, dependencies=[Depends(require_csrf)])
def revise(
    review_id: UUID,
    unit_id: UUID,
    body: RevisedMinutes,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> ReviewView:
    actor = _actor(db, auth, unit_id, response)
    require_capability(db, "context.manage", unit_id)
    latest = _latest(db, actor, unit_id, review_id)
    if latest.status != "draft" or latest.row_version != body.expected_version:
        raise HTTPException(409, "the draft is no longer current")
    return _save(db, actor, request, unit_id, review_id, body.expected_version + 1, "revised", body)


@router.post("/{review_id}/approve", status_code=201, dependencies=[Depends(require_csrf)])
def approve(
    review_id: UUID,
    unit_id: UUID,
    body: ApproveMinutes,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> ReviewView:
    actor = _actor(db, auth, unit_id, response)
    require_capability(db, "context.review", unit_id)
    latest = _latest(db, actor, unit_id, review_id)
    if latest.status != "draft" or latest.row_version != body.expected_version:
        raise HTTPException(409, "the draft is no longer current")
    if not latest.ready():
        raise HTTPException(422, "complete the minutes and hold the meeting before approval")
    return _save(
        db, actor, request, unit_id, review_id, body.expected_version + 1, "approved", latest
    )
