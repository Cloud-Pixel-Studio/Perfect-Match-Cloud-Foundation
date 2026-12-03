"""Independent decisions on immutable document-import reconciliation snapshots."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from pmc_api.audit_service import record_document
from pmc_api.auth import Authenticated, require_csrf
from pmc_api.database import get_db
from pmc_api.documents import Code, SourceKey, SourceName, SourceRevision, Title
from pmc_api.organization_service import OrganizationActor
from pmc_api.qms_access import actor_context

router = APIRouter(prefix="/documents/import-reviews", tags=["documents"])
DB = Annotated[Session, Depends(get_db)]
Hash = Annotated[str, StringConstraints(min_length=64, max_length=64, pattern="^[a-f0-9]{64}$")]
Decision = Literal["accepted", "returned"]


class ManifestEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source_system: SourceName
    source_id: SourceKey
    source_revision: SourceRevision
    source_process: SourceKey
    document_code: Code
    title: Title
    pdf_sha256: Hash | None
    pdf_size: Annotated[int, Field(strict=True, ge=1, le=20 * 1024 * 1024)] | None

    @field_validator(
        "source_system", "source_id", "source_revision", "source_process", "document_code", "title"
    )
    @classmethod
    def valid_text(cls, value: str) -> str:
        if not value.isprintable():
            raise ValueError("use printable single-line text")
        return value

    @model_validator(mode="after")
    def valid_attachment(self) -> ManifestEntry:
        if (self.pdf_sha256 is None) != (self.pdf_size is None):
            raise ValueError("provide both PDF fields or neither")
        return self


class SubmitImportReview(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: UUID
    unit_id: UUID
    batch_id: UUID
    manifest_sha256: Hash
    entries: Annotated[list[ManifestEntry], Field(min_length=1, max_length=50)]

    @model_validator(mode="after")
    def unique_source_ids(self) -> SubmitImportReview:
        if len({entry.source_id for entry in self.entries}) != len(self.entries):
            raise ValueError("use each source identifier once")
        return self


class DecideImportReview(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: Decision
    reason: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1000)]

    @field_validator("reason")
    @classmethod
    def valid_text(cls, value: str) -> str:
        if not value.isprintable():
            raise ValueError("use printable single-line text")
        return value


class ReviewedEntry(ManifestEntry):
    document_id: UUID
    revision_id: UUID


class ReviewSummary(BaseModel):
    id: UUID
    unit_id: UUID
    author_user_id: UUID
    batch_id: UUID
    manifest_sha256: Hash
    status: Literal["submitted", "accepted", "returned"]
    submitted_at: datetime
    reviewer_user_id: UUID | None
    decided_at: datetime | None
    reason: str | None


class ReviewView(ReviewSummary):
    entries: list[ReviewedEntry]
    can_decide: bool = False


class ReviewPage(BaseModel):
    items: list[ReviewSummary]
    has_more: bool
    can_review: bool


def _scope(
    db: Session, auth: Authenticated, unit_id: UUID, response: Response
) -> tuple[OrganizationActor, bool, bool]:
    actor = actor_context(db, auth)
    can_submit, can_review = db.execute(
        text("""
            SELECT (public.qms_has_capability('projects.manage',:unit)
                AND public.qms_has_capability('documents.author',:unit)
                AND public.qms_has_capability('processes.read',:unit)),
                (public.qms_has_capability('projects.read',:unit)
                AND public.qms_has_capability('documents.review',:unit))
        """),
        {"unit": unit_id},
    ).one()
    if not can_submit and not can_review:
        raise HTTPException(403, "migration review authority is not granted for this unit")
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["X-Tenant-ID"] = str(actor.tenant_id)
    return actor, bool(can_submit), bool(can_review)


def _view(db: Session, tenant_id: UUID, unit_id: UUID, review_id: UUID) -> ReviewView:
    row = (
        db.execute(
            text("""
            SELECT * FROM public.qms_document_import_reviews
            WHERE tenant_id=:tenant AND unit_id=:unit AND id=:id
        """),
            {"tenant": tenant_id, "unit": unit_id, "id": review_id},
        )
        .mappings()
        .one_or_none()
    )
    if row is None:
        raise HTTPException(404, "document import review not found")
    return ReviewView.model_validate(row)


def _values(review: ReviewView) -> dict[str, object]:
    return {
        "unit_id": str(review.unit_id),
        "batch_id": str(review.batch_id),
        "author_user_id": str(review.author_user_id),
        "manifest_sha256": review.manifest_sha256,
        "status": review.status,
        "reviewer_user_id": (str(review.reviewer_user_id) if review.reviewer_user_id else None),
        "item_count": len(review.entries),
        "reason_hash": hashlib.sha256(review.reason.encode()).hexdigest()
        if review.reason
        else None,
    }


def _audit(
    db: Session,
    actor: OrganizationActor,
    request: Request,
    review: ReviewView,
    previous: ReviewView | None = None,
) -> None:
    record_document(
        db,
        tenant_id=actor.tenant_id,
        actor_user_id=actor.user_id,
        actor_display_name=actor.display_name,
        actor_role=actor.role,
        action=f"document_import.{review.status}",
        resource_id=review.id,
        request_id=request.state.request_id,
        old_values=_values(previous) if previous else None,
        new_values=_values(review),
    )


@contextmanager
def _write(db: Session) -> Iterator[None]:
    try:
        yield
        db.commit()
    except DBAPIError as error:
        db.rollback()
        args = getattr(error.orig, "args", ())
        detail = args[0] if args and isinstance(args[0], dict) else {}
        state = getattr(error.orig, "sqlstate", None) or detail.get("C")
        if state == "42501":
            raise HTTPException(403, "migration review authority changed") from error
        if state in {"23503", "23505", "23514"}:
            raise HTTPException(
                409, "reconciliation changed or a review is already open or decided"
            ) from error
        if state in {"40001", "40P01"}:
            raise HTTPException(503, "concurrent change interrupted this request; retry") from error
        raise
    except Exception:
        db.rollback()
        raise


@router.get("", response_model=ReviewPage)
def list_document_import_reviews(
    unit_id: UUID,
    response: Response,
    db: DB,
    auth: Authenticated,
    batch_id: UUID | None = None,
    limit: Annotated[int, Query(ge=1, le=50)] = 25,
    offset: Annotated[int, Query(ge=0, le=100000)] = 0,
) -> ReviewPage:
    actor, _, can_review = _scope(db, auth, unit_id, response)
    rows = (
        db.execute(
            text("""
            SELECT id,unit_id,author_user_id,batch_id,manifest_sha256,status,
                   submitted_at,reviewer_user_id,decided_at,reason
            FROM public.qms_document_import_reviews
            WHERE tenant_id=:tenant AND unit_id=:unit
              AND (CAST(:batch AS uuid) IS NULL OR batch_id=:batch)
            ORDER BY submitted_at DESC,id LIMIT :limit OFFSET :offset
        """),
            {
                "tenant": actor.tenant_id,
                "unit": unit_id,
                "batch": batch_id,
                "limit": limit + 1,
                "offset": offset,
            },
        )
        .mappings()
        .all()
    )
    return ReviewPage(
        items=[ReviewSummary.model_validate(row) for row in rows[:limit]],
        has_more=len(rows) > limit,
        can_review=can_review,
    )


@router.get("/{review_id}", response_model=ReviewView)
def get_document_import_review(
    review_id: UUID,
    unit_id: UUID,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> ReviewView:
    actor, _, can_review = _scope(db, auth, unit_id, response)
    view = _view(db, actor.tenant_id, unit_id, review_id)
    view.can_decide = (
        can_review and view.author_user_id != actor.user_id and view.status == "submitted"
    )
    return view


@router.post(
    "",
    status_code=201,
    response_model=ReviewView,
    dependencies=[Depends(require_csrf)],
    responses={200: {"model": ReviewView, "description": "Existing submission"}},
)
def submit_document_import_review(
    body: SubmitImportReview,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> ReviewView:
    actor, can_submit, _ = _scope(db, auth, body.unit_id, response)
    if not can_submit:
        raise HTTPException(403, "document import author authority is required")
    entries = sorted(
        (entry.model_dump(mode="json") for entry in body.entries),
        key=lambda entry: entry["source_id"],
    )
    payload = json.dumps(entries, sort_keys=True, ensure_ascii=True, separators=(",", ":"))
    digest = hashlib.sha256(
        f"{body.batch_id}:{body.manifest_sha256}:{payload}".encode()
    ).hexdigest()
    params = {
        "tenant": actor.tenant_id,
        "unit": body.unit_id,
        "author": actor.user_id,
        "batch": body.batch_id,
        "manifest": body.manifest_sha256,
        "id": body.id,
        "digest": digest,
        "entries": payload,
    }
    with _write(db):
        key = f"document-import-review:{actor.tenant_id}:{body.unit_id}:{actor.user_id}:{body.id}"
        db.execute(text("SELECT pg_advisory_xact_lock(hashtextextended(:key,0))"), {"key": key})
        existing = db.scalar(
            text("""
                SELECT request_sha256 FROM public.qms_document_import_reviews
                WHERE tenant_id=:tenant AND unit_id=:unit AND author_user_id=:author AND id=:id
            """),
            params,
        )
        if existing is not None:
            if existing != digest:
                raise HTTPException(409, "review identifier was used with different data")
            response.status_code = 200
            return _view(db, actor.tenant_id, body.unit_id, body.id)
        db.execute(
            text("""
                INSERT INTO public.qms_document_import_reviews
                    (id,tenant_id,unit_id,author_user_id,batch_id,manifest_sha256,request_sha256,entries)
                VALUES (:id,:tenant,:unit,:author,:batch,:manifest,:digest,CAST(:entries AS jsonb))
            """),
            params,
        )
        view = _view(db, actor.tenant_id, body.unit_id, body.id)
        _audit(db, actor, request, view)
        return view


@router.post(
    "/{review_id}/decision", response_model=ReviewView, dependencies=[Depends(require_csrf)]
)
def decide_document_import_review(
    review_id: UUID,
    unit_id: UUID,
    body: DecideImportReview,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> ReviewView:
    actor, _, can_review = _scope(db, auth, unit_id, response)
    if not can_review:
        raise HTTPException(403, "independent review authority is required")
    with _write(db):
        before = _view(db, actor.tenant_id, unit_id, review_id)
        if before.author_user_id == actor.user_id:
            raise HTTPException(403, "the batch author cannot decide this review")
        result = db.execute(
            text("""
                UPDATE public.qms_document_import_reviews
                SET status=:status, reviewer_user_id=:actor, reason=:reason
                WHERE tenant_id=:tenant AND unit_id=:unit AND id=:id AND status='submitted'
                RETURNING id
            """),
            {
                "tenant": actor.tenant_id,
                "unit": unit_id,
                "id": review_id,
                "actor": actor.user_id,
                "status": body.status,
                "reason": body.reason,
            },
        ).scalar_one_or_none()
        view = _view(db, actor.tenant_id, unit_id, review_id)
        if result is None:
            if (
                view.status == body.status
                and view.reviewer_user_id == actor.user_id
                and view.reason == body.reason
            ):
                return view
            raise HTTPException(409, "a decision has already been recorded")
        _audit(db, actor, request, view, before)
        return view
