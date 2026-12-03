"""Scoped controlled documents and revision commands."""

from __future__ import annotations

import asyncio
import hashlib
import tempfile
from collections.abc import AsyncIterator, Callable
from contextlib import suppress
from datetime import UTC, date, datetime
from typing import Annotated, BinaryIO, Literal, cast
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)
from sqlalchemy import or_, select, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from pmc_api import audit_service
from pmc_api.antivirus import ScanUnavailable, ScanVerdict, scan
from pmc_api.auth import Authenticated, require_csrf
from pmc_api.config import get_settings
from pmc_api.database import get_db
from pmc_api.models import QMSDocument, QMSDocumentRevision, QMSProcess
from pmc_api.organization_service import OrganizationActor
from pmc_api.qms_access import actor_context, require_capability
from pmc_api.storage import get_object_storage

router = APIRouter(prefix="/documents", tags=["documents"])
DB = Annotated[Session, Depends(get_db)]
Code = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=40)]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
DocumentType = Annotated[
    str, Field(pattern="^(policy|procedure|work_instruction|form|record_template|manual|other)$")
]
SourceName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]
SourceKey = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
SourceRevision = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=60)
]
_upload_gate = asyncio.Lock()
_active_uploads = 0
_max_concurrent_uploads = 4
_document_view_capabilities = (
    "documents.read",
    "documents.author",
    "documents.review",
    "documents.approve",
    "documents.release",
    "documents.obsolete",
)


def require_document_view(db: Session, unit_id: UUID) -> None:
    """Match the document/revision SELECT policy with an explicit API denial."""
    if not any(
        db.scalar(
            text("SELECT qms_has_capability(:capability, :unit)"),
            {"capability": capability, "unit": unit_id},
        )
        for capability in _document_view_capabilities
    ):
        raise HTTPException(403, "document responsibility is not granted for this scope")


async def upload_capacity() -> AsyncIterator[None]:
    global _active_uploads
    async with _upload_gate:
        if _active_uploads >= _max_concurrent_uploads:
            raise HTTPException(503, "document upload capacity is temporarily full")
        _active_uploads += 1
    try:
        yield
    finally:
        async with _upload_gate:
            _active_uploads -= 1


class DocumentInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    unit_id: UUID
    process_id: UUID
    code: Code
    title: Title
    document_type: DocumentType
    owner_user_id: UUID | None = None


class DocumentImportRow(BaseModel):
    model_config = ConfigDict(extra="forbid")

    process_id: UUID
    code: Code
    title: Title
    document_type: DocumentType
    source_id: SourceKey
    source_revision: SourceRevision
    source_process: SourceKey

    @field_validator("code", "title", "source_id", "source_revision", "source_process")
    @classmethod
    def plain_text(cls, value: str) -> str:
        if not value.isprintable():
            raise ValueError("use printable single-line text")
        return value


class DocumentImportBatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    batch_id: UUID
    unit_id: UUID
    source_system: SourceName
    rows: Annotated[list[DocumentImportRow], Field(min_length=1, max_length=50)]

    @field_validator("source_system")
    @classmethod
    def plain_source(cls, value: str) -> str:
        if not value.isprintable():
            raise ValueError("use a printable single-line source name")
        return value

    @model_validator(mode="after")
    def unique_rows(self) -> DocumentImportBatch:
        if len({row.code.lower() for row in self.rows}) != len(self.rows):
            raise ValueError("document codes must be unique within a batch")
        if len({row.source_id for row in self.rows}) != len(self.rows):
            raise ValueError("source record identifiers must be unique within a batch")
        return self


class DocumentImportEntry(BaseModel):
    ordinal: int
    source_system: str
    source_id: str
    source_revision: str
    source_process: str
    document_id: UUID
    revision_id: UUID


class DocumentImportReceipt(BaseModel):
    batch_id: UUID
    unit_id: UUID
    entries: list[DocumentImportEntry]


class DocumentImportFile(BaseModel):
    ordinal: int
    revision_id: UUID
    code: str
    title: str
    file_state: Literal["missing", "quarantined", "clean", "rejected"]
    can_attach: bool
    sha256: str | None
    size: int | None


class DocumentImportFiles(BaseModel):
    batch_id: UUID
    unit_id: UUID
    files: list[DocumentImportFile]


class RevisionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=40)]
    change_summary: str = Field(default="", max_length=4000)
    revision_date: date = Field(default_factory=date.today)


class Command(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_version: int = Field(ge=1)


class DocumentResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: UUID
    tenant_id: UUID
    unit_id: UUID
    process_id: UUID
    code: str
    title: str
    document_type: str
    owner_user_id: UUID | None
    status: str
    current_revision_id: UUID | None
    row_version: int
    created_by_user_id: UUID
    created_at: datetime
    updated_at: datetime


class RevisionResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: UUID
    tenant_id: UUID
    document_id: UUID
    revision: str
    status: str
    prepared_by_user_id: UUID
    prepared_by_display_name: str | None = None
    reviewed_by_user_id: UUID | None
    reviewed_by_display_name: str | None = None
    approved_by_user_id: UUID | None
    approved_by_display_name: str | None = None
    change_summary: str
    revision_date: date
    effective_date: date | None
    review_date: date | None
    file_state: str
    file_sha256: str | None
    file_size: int | None
    file_media_type: str | None
    row_version: int
    created_at: datetime


class ProcessReferenceResponse(BaseModel):
    id: UUID
    code: str
    name: str


def _revision_response(db: Session, revision: QMSDocumentRevision) -> RevisionResponse:
    names = {
        row.user_id: row.display_name
        for row in db.execute(
            text("SELECT user_id, display_name FROM organization_member_directory()")
        )
    }
    return RevisionResponse.model_validate(revision).model_copy(
        update={
            "prepared_by_display_name": names.get(revision.prepared_by_user_id),
            "reviewed_by_display_name": names.get(revision.reviewed_by_user_id),
            "approved_by_display_name": names.get(revision.approved_by_user_id),
        }
    )


@router.get("/processes", response_model=list[ProcessReferenceResponse])
def document_processes(
    db: DB,
    auth: Authenticated,
    unit_id: UUID,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0, le=1000000)] = 0,
    search: Annotated[str, Query(max_length=160)] = "",
) -> list[ProcessReferenceResponse]:
    actor = actor_context(db, auth)
    require_capability(db, "documents.author", unit_id)
    require_capability(db, "processes.read", unit_id)
    query = select(QMSProcess).where(
        QMSProcess.tenant_id == actor.tenant_id,
        QMSProcess.unit_id == unit_id,
        QMSProcess.status == "active",
    )
    if search.strip():
        pattern = (
            "%" + search.strip().replace("!", "!!").replace("%", "!%").replace("_", "!_") + "%"
        )
        query = query.where(
            QMSProcess.code.ilike(pattern, escape="!") | QMSProcess.name.ilike(pattern, escape="!")
        )
    rows = db.scalars(query.order_by(QMSProcess.code, QMSProcess.id).limit(limit).offset(offset))
    return [ProcessReferenceResponse(id=row.id, code=row.code, name=row.name) for row in rows]


def _audit(
    db: Session,
    actor: OrganizationActor,
    request_id: UUID,
    action: str,
    resource: UUID,
    old: dict[str, object] | None,
    new: dict[str, object],
) -> None:
    audit_service.record_document(
        db,
        tenant_id=actor.tenant_id,
        actor_user_id=actor.user_id,
        actor_display_name=actor.display_name,
        actor_role=actor.role,
        action=action,
        resource_id=resource,
        request_id=request_id,
        old_values=old,
        new_values=new,
    )


def _commit(
    db: Session,
    actor: OrganizationActor,
    request: Request,
    action: str,
    resource: UUID,
    old: dict[str, object] | None,
    new: dict[str, object],
) -> None:
    try:
        _audit(db, actor, request.state.request_id, action, resource, old, new)
        db.commit()
    except Exception:
        db.rollback()
        raise


def _reserve_upload_space(db: Session, unit_id: UUID, size: int) -> None:
    try:
        db.execute(
            text("SELECT public.reserve_document_storage(:unit, :size)"),
            {"unit": unit_id, "size": size},
        )
    except DBAPIError as error:
        original = error.orig
        args = getattr(original, "args", ())
        detail = args[0] if args and isinstance(args[0], dict) else {}
        code = getattr(original, "sqlstate", None) or detail.get("C")
        if code == "P0064":
            raise HTTPException(507, "PDF exceeds the company's remaining storage") from error
        if code == "42501":
            raise HTTPException(403, "document upload is not permitted") from error
        raise


def _dvalues(d: QMSDocument) -> dict[str, object]:
    return {
        "unit_id": str(d.unit_id),
        "process_id": str(d.process_id),
        "code": d.code,
        "title": d.title,
        "document_type": d.document_type,
        "owner_user_id": str(d.owner_user_id) if d.owner_user_id else None,
        "status": d.status,
        "current_revision_id": str(d.current_revision_id) if d.current_revision_id else None,
        "row_version": d.row_version,
    }


def _rvalues(r: QMSDocumentRevision) -> dict[str, object]:
    return {
        "document_id": str(r.document_id),
        "revision": r.revision,
        "status": r.status,
        "prepared_by_user_id": str(r.prepared_by_user_id),
        "reviewed_by_user_id": str(r.reviewed_by_user_id) if r.reviewed_by_user_id else None,
        "approved_by_user_id": str(r.approved_by_user_id) if r.approved_by_user_id else None,
        "file_state": r.file_state,
        "file_sha256": r.file_sha256,
        "file_size": r.file_size,
        "row_version": r.row_version,
        "effective_date": r.effective_date.isoformat() if r.effective_date else None,
        "review_date": r.review_date.isoformat() if r.review_date else None,
    }


def _document_draft(body: DocumentInput, actor: OrganizationActor, now: datetime) -> QMSDocument:
    return QMSDocument(
        id=uuid4(),
        tenant_id=actor.tenant_id,
        **body.model_dump(),
        status="draft",
        current_revision_id=None,
        row_version=1,
        created_by_user_id=actor.user_id,
        created_at=now,
        updated_at=now,
    )


def _revision_draft(
    body: RevisionInput, document_id: UUID, actor: OrganizationActor, now: datetime
) -> QMSDocumentRevision:
    return QMSDocumentRevision(
        id=uuid4(),
        tenant_id=actor.tenant_id,
        document_id=document_id,
        **body.model_dump(exclude={"revision_date"}),
        revision_date=body.revision_date,
        status="draft",
        prepared_by_user_id=actor.user_id,
        reviewed_by_user_id=None,
        approved_by_user_id=None,
        effective_date=None,
        review_date=None,
        file_state="missing",
        file_object_key=None,
        file_sha256=None,
        file_size=None,
        file_media_type=None,
        row_version=1,
        created_at=now,
    )


def _document_import_scope(db: Session, auth: Authenticated, unit_id: UUID) -> OrganizationActor:
    actor = actor_context(db, auth)
    for capability in ("projects.manage", "documents.author", "processes.read"):
        require_capability(db, capability, unit_id)
    return actor


_IMPORT_RECEIPT = text("""
    SELECT ordinal,source_system,source_id,source_revision,source_process,
           document_id,revision_id,payload_sha256
    FROM public.qms_document_import_entries
    WHERE tenant_id=:tenant AND unit_id=:unit AND actor_user_id=:actor AND batch_id=:batch
    ORDER BY ordinal
""")
_IMPORT_ENTRY = text("""
    INSERT INTO public.qms_document_import_entries (
        tenant_id,unit_id,actor_user_id,batch_id,ordinal,payload_sha256,
        source_system,source_id,source_revision,source_process,document_id,revision_id,created_at
    ) VALUES (
        :tenant,:unit,:actor,:batch,:ordinal,:digest,
        :source_system,:source_id,:source_revision,:source_process,:document_id,:revision_id,:now
    )
""")


@router.get("/import-batches/{batch_id}", response_model=DocumentImportReceipt)
def get_document_import_batch(
    batch_id: UUID, unit_id: UUID, response: Response, db: DB, auth: Authenticated
) -> DocumentImportReceipt:
    actor = _document_import_scope(db, auth, unit_id)
    params = {"tenant": actor.tenant_id, "actor": actor.user_id, "unit": unit_id, "batch": batch_id}
    rows = db.execute(_IMPORT_RECEIPT, params).mappings().all()
    if not rows:
        raise HTTPException(404, "import batch not found")
    response.headers["Cache-Control"] = "private, no-store"
    return DocumentImportReceipt(
        batch_id=batch_id,
        unit_id=unit_id,
        entries=[DocumentImportEntry.model_validate(row) for row in rows],
    )


@router.get("/import-batches/{batch_id}/files", response_model=DocumentImportFiles)
def get_document_import_files(
    batch_id: UUID, unit_id: UUID, response: Response, db: DB, auth: Authenticated
) -> DocumentImportFiles:
    actor = _document_import_scope(db, auth, unit_id)
    result = (
        db.execute(
            text("""
        SELECT i.ordinal, i.revision_id, d.code, d.title, r.file_state,
               (d.status <> 'obsolete' AND r.status = 'draft' AND r.file_state = 'missing')
                   AS can_attach,
               r.file_sha256 AS sha256, r.file_size AS size
        FROM public.qms_document_import_entries i
        JOIN public.qms_documents d ON (d.id, d.tenant_id, d.unit_id) =
                                       (i.document_id, i.tenant_id, i.unit_id)
        JOIN public.qms_document_revisions r ON (r.id, r.document_id, r.tenant_id) =
                                               (i.revision_id, i.document_id, i.tenant_id)
        WHERE i.tenant_id=:tenant AND i.unit_id=:unit
          AND i.actor_user_id=:actor AND i.batch_id=:batch
        ORDER BY i.ordinal
        """),
            {"tenant": actor.tenant_id, "unit": unit_id, "actor": actor.user_id, "batch": batch_id},
        )
        .mappings()
        .all()
    )
    if not result:
        raise HTTPException(404, "import batch not found")
    response.headers["Cache-Control"] = "private, no-store"
    return DocumentImportFiles(
        batch_id=batch_id,
        unit_id=unit_id,
        files=[DocumentImportFile.model_validate(row) for row in result],
    )


@router.post(
    "/import-batches",
    status_code=201,
    response_model=DocumentImportReceipt,
    responses={200: {"model": DocumentImportReceipt, "description": "Existing batch receipt"}},
    dependencies=[Depends(require_csrf)],
)
def create_document_import_batch(
    request: Request, response: Response, body: DocumentImportBatch, db: DB, auth: Authenticated
) -> DocumentImportReceipt:
    actor = _document_import_scope(db, auth, body.unit_id)
    params = {
        "tenant": actor.tenant_id,
        "actor": actor.user_id,
        "unit": body.unit_id,
        "batch": body.batch_id,
    }
    digest = hashlib.sha256(body.model_dump_json().encode()).hexdigest()
    response.headers["Cache-Control"] = "private, no-store"
    lock = f"document-import:{actor.tenant_id}:{body.unit_id}:{actor.user_id}:{body.batch_id}"
    try:
        db.execute(text("SELECT pg_advisory_xact_lock(hashtextextended(:lock, 0))"), {"lock": lock})
        existing = db.execute(_IMPORT_RECEIPT, params).mappings().all()
        if existing:
            if len(existing) != len(body.rows) or any(
                row["payload_sha256"] != digest for row in existing
            ):
                raise HTTPException(409, "batch identifier was already used with different data")
            response.status_code = 200
            return DocumentImportReceipt(
                batch_id=body.batch_id,
                unit_id=body.unit_id,
                entries=[DocumentImportEntry.model_validate(row) for row in existing],
            )

        targets = {item.process_id for item in body.rows}
        available = db.scalars(
            select(QMSProcess.id).where(
                QMSProcess.tenant_id == actor.tenant_id,
                QMSProcess.unit_id == body.unit_id,
                QMSProcess.status == "active",
                QMSProcess.id.in_(targets),
            )
        ).all()
        if set(available) != targets:
            raise HTTPException(409, "each destination process must be active in this unit")

        now = datetime.now(UTC)
        entries: list[DocumentImportEntry] = []
        for ordinal, item in enumerate(body.rows, 1):
            document = _document_draft(
                DocumentInput(
                    unit_id=body.unit_id,
                    process_id=item.process_id,
                    code=item.code,
                    title=item.title,
                    document_type=item.document_type,
                ),
                actor,
                now,
            )
            db.add(document)
            db.flush()
            revision = _revision_draft(
                RevisionInput(revision="1", revision_date=now.date()), document.id, actor, now
            )
            db.add(revision)
            db.flush()
            entry = DocumentImportEntry(
                ordinal=ordinal,
                source_system=body.source_system,
                source_id=item.source_id,
                source_revision=item.source_revision,
                source_process=item.source_process,
                document_id=document.id,
                revision_id=revision.id,
            )
            db.execute(
                _IMPORT_ENTRY, {**params, **entry.model_dump(), "digest": digest, "now": now}
            )
            _audit(
                db,
                actor,
                request.state.request_id,
                "document.created",
                document.id,
                None,
                _dvalues(document),
            )
            _audit(
                db,
                actor,
                request.state.request_id,
                "revision.created",
                revision.id,
                None,
                _rvalues(revision),
            )
            entries.append(entry)
        db.commit()
    except DBAPIError as error:
        db.rollback()
        args = getattr(error.orig, "args", ())
        detail = args[0] if args and isinstance(args[0], dict) else {}
        code = getattr(error.orig, "sqlstate", None) or detail.get("C")
        if code == "42501":
            raise HTTPException(403, "import authorization changed") from error
        if code in {"40001", "40P01"}:
            raise HTTPException(
                503, "import interrupted by a concurrent change; retry the same batch"
            ) from error
        if code in {"23503", "23505", "23514"}:
            raise HTTPException(
                409, "import conflicts with the destination or source provenance"
            ) from error
        raise
    except Exception:
        db.rollback()
        raise
    return DocumentImportReceipt(batch_id=body.batch_id, unit_id=body.unit_id, entries=entries)


@router.get("", response_model=list[DocumentResponse])
def list_documents(
    db: DB,
    auth: Authenticated,
    unit_id: UUID,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0, le=1_000_000)] = 0,
    search: Annotated[str, Query(max_length=160)] = "",
) -> list[QMSDocument]:
    actor = actor_context(db, auth)
    require_document_view(db, unit_id)
    query = select(QMSDocument).where(
        QMSDocument.tenant_id == actor.tenant_id, QMSDocument.unit_id == unit_id
    )
    if search.strip():
        pattern = (
            "%" + search.strip().replace("!", "!!").replace("%", "!%").replace("_", "!_") + "%"
        )
        query = query.where(
            or_(
                QMSDocument.code.ilike(pattern, escape="!"),
                QMSDocument.title.ilike(pattern, escape="!"),
            )
        )
    return list(
        db.scalars(query.order_by(QMSDocument.code, QMSDocument.id).limit(limit + 1).offset(offset))
    )


@router.post(
    "", status_code=201, response_model=DocumentResponse, dependencies=[Depends(require_csrf)]
)
def create_document(
    request: Request, body: DocumentInput, db: DB, auth: Authenticated
) -> QMSDocument:
    actor = actor_context(db, auth)
    require_capability(db, "documents.author", body.unit_id)
    require_capability(db, "processes.read", body.unit_id)
    row = _document_draft(body, actor, datetime.now(UTC))
    db.add(row)
    try:
        db.flush()
        _commit(db, actor, request, "document.created", row.id, None, _dvalues(row))
    except DBAPIError as e:
        db.rollback()
        raise HTTPException(409, "document scope or code is invalid") from e
    return row


@router.post(
    "/{document_id}/obsolete",
    response_model=DocumentResponse,
    dependencies=[Depends(require_csrf)],
)
def obsolete_document(
    document_id: UUID,
    request: Request,
    command: Command,
    db: DB,
    auth: Authenticated,
) -> QMSDocument:
    actor = actor_context(db, auth)
    document = db.scalar(
        select(QMSDocument)
        .where(QMSDocument.id == document_id, QMSDocument.tenant_id == actor.tenant_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if document is None:
        raise HTTPException(404, "document not found")
    require_capability(db, "documents.obsolete", document.unit_id)
    if document.row_version != command.expected_version:
        raise HTTPException(409, "document changed; refresh before retrying")
    if document.status == "obsolete":
        raise HTTPException(409, "document is already obsolete")
    before = _dvalues(document)
    document.status = "obsolete"
    document.row_version += 1
    document.updated_at = datetime.now(UTC)
    try:
        db.flush()
        _commit(db, actor, request, "document.obsoleted", document.id, before, _dvalues(document))
    except Exception:
        db.rollback()
        raise
    return document


@router.get("/{document_id}/revisions", response_model=list[RevisionResponse])
def revisions(document_id: UUID, db: DB, auth: Authenticated) -> list[RevisionResponse]:
    actor = actor_context(db, auth)
    document = db.scalar(
        select(QMSDocument).where(
            QMSDocument.id == document_id, QMSDocument.tenant_id == actor.tenant_id
        )
    )
    if document is None:
        raise HTTPException(404, "document not found")
    require_document_view(db, document.unit_id)
    names = {
        row.user_id: row.display_name
        for row in db.execute(
            text("SELECT user_id, display_name FROM organization_member_directory()")
        )
    }
    rows = db.scalars(
        select(QMSDocumentRevision)
        .where(
            QMSDocumentRevision.document_id == document_id,
            QMSDocumentRevision.tenant_id == actor.tenant_id,
        )
        .order_by(QMSDocumentRevision.created_at.desc())
        .limit(100)
    )
    return [
        RevisionResponse.model_validate(revision).model_copy(
            update={
                "prepared_by_display_name": names.get(revision.prepared_by_user_id),
                "reviewed_by_display_name": names.get(revision.reviewed_by_user_id),
                "approved_by_display_name": names.get(revision.approved_by_user_id),
            }
        )
        for revision in rows
    ]


@router.post(
    "/{document_id}/revisions",
    status_code=201,
    response_model=RevisionResponse,
    dependencies=[Depends(require_csrf)],
)
def create_revision(
    document_id: UUID, request: Request, body: RevisionInput, db: DB, auth: Authenticated
) -> RevisionResponse:
    actor = actor_context(db, auth)
    doc = db.scalar(
        select(QMSDocument)
        .where(QMSDocument.id == document_id, QMSDocument.tenant_id == actor.tenant_id)
        .with_for_update()
    )
    if doc is None:
        raise HTTPException(404, "document not found")
    require_capability(db, "documents.author", doc.unit_id)
    if doc.status == "obsolete":
        raise HTTPException(409, "obsolete document cannot receive revisions")
    row = _revision_draft(body, doc.id, actor, datetime.now(UTC))
    db.add(row)
    try:
        db.flush()
        _commit(db, actor, request, "revision.created", row.id, None, _rvalues(row))
    except DBAPIError as e:
        db.rollback()
        raise HTTPException(409, "revision code already exists or document is invalid") from e
    actor_context(db, auth)
    return _revision_response(db, row)


def transition_revision(
    document_id: UUID,
    revision_id: UUID,
    command: Command,
    action: str,
    db: Session,
    auth: Authenticated,
    request: Request,
) -> QMSDocumentRevision:
    actor = actor_context(db, auth)
    # Review commands change only the revision and use the parent's immutable
    # scope. Locking the parent FOR UPDATE would also require author/release/
    # obsolete authority through its RLS policy, which reviewers need not have.
    document_query = select(QMSDocument).where(
        QMSDocument.id == document_id, QMSDocument.tenant_id == actor.tenant_id
    )
    if action == "release":
        # Serialize current/previous revision replacement by parent first, then
        # child. A waiter must not hold a revision that another release needs.
        document_query = document_query.with_for_update()
    doc = db.scalar(document_query.execution_options(populate_existing=True))
    if doc is None:
        raise HTTPException(404, "document not found")
    revision = db.scalar(
        select(QMSDocumentRevision)
        .where(
            QMSDocumentRevision.id == revision_id,
            QMSDocumentRevision.document_id == document_id,
            QMSDocumentRevision.tenant_id == actor.tenant_id,
        )
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if revision is None:
        raise HTTPException(404, "revision not found")
    if revision.row_version != command.expected_version:
        raise HTTPException(409, "revision changed; refresh before retrying")
    before = _rvalues(revision)
    try:
        if action == "submit":
            require_capability(db, "documents.review", doc.unit_id)
            if revision.status not in {"draft", "rejected"}:
                raise HTTPException(409, "only draft or rejected revisions can be submitted")
            revision.status = "under_review"
        elif action == "approve":
            require_capability(db, "documents.approve", doc.unit_id)
            if revision.status != "under_review" or revision.prepared_by_user_id == actor.user_id:
                raise HTTPException(
                    403, "revision cannot be approved by its preparer or in this state"
                )
            if revision.file_state != "clean":
                raise HTTPException(409, "revision file must pass the configured security scan")
            revision.status = "approved"
            revision.reviewed_by_user_id = actor.user_id
            revision.approved_by_user_id = actor.user_id
            revision.review_date = datetime.now(UTC).date()
        elif action == "reject":
            require_capability(db, "documents.review", doc.unit_id)
            if revision.status != "under_review":
                raise HTTPException(409, "only revisions under review can be rejected")
            revision.status = "rejected"
            revision.reviewed_by_user_id = actor.user_id
            revision.review_date = datetime.now(UTC).date()
        elif action == "release":
            require_capability(db, "documents.release", doc.unit_id)
            if revision.status != "approved" or revision.file_state != "clean":
                raise HTTPException(409, "only approved revisions with clean files can be released")
            previous = db.scalar(
                select(QMSDocumentRevision)
                .where(
                    QMSDocumentRevision.document_id == document_id,
                    QMSDocumentRevision.status == "active",
                )
                .with_for_update()
            )
            if previous is not None:
                previous.status = "superseded"
                previous.row_version += 1
                # The unique active-revision index is immediate. Retire the old row
                # before activating the target, independent of UUID/flush ordering.
                db.flush([previous])
            revision.status = "active"
            revision.reviewed_by_user_id = revision.reviewed_by_user_id or actor.user_id
            revision.effective_date = revision.effective_date or datetime.now(UTC).date()
            doc.status = "active"
            doc.current_revision_id = revision.id
            doc.row_version += 1
            doc.updated_at = datetime.now(UTC)
        revision.row_version += 1
        db.flush()
        _commit(
            db,
            actor,
            request,
            "revision."
            + (
                "released"
                if action == "release"
                else "approved"
                if action == "approve"
                else "rejected"
                if action == "reject"
                else "submitted"
            ),
            revision.id,
            before,
            _rvalues(revision),
        )
    except Exception:
        db.rollback()
        raise
    return revision


for _action in ("submit", "approve", "reject", "release"):

    def _endpoint_factory(action: str) -> Callable[..., RevisionResponse]:
        def endpoint(
            document_id: UUID,
            revision_id: UUID,
            request: Request,
            body: Command,
            db: DB,
            auth: Authenticated,
        ) -> RevisionResponse:
            revision = transition_revision(
                document_id, revision_id, body, action, db, auth, request
            )
            actor_context(db, auth)
            return _revision_response(db, revision)

        return endpoint

    router.add_api_route(
        "/{document_id}/revisions/{revision_id}/" + _action,
        _endpoint_factory(_action),
        methods=["POST"],
        response_model=RevisionResponse,
        dependencies=[Depends(require_csrf)],
    )


@router.put(
    "/{document_id}/revisions/{revision_id}/file",
    status_code=202,
    dependencies=[Depends(require_csrf), Depends(upload_capacity)],
)
async def quarantine_revision_file(
    document_id: UUID, revision_id: UUID, request: Request, db: DB, auth: Authenticated
) -> dict[str, object]:
    from botocore.exceptions import ClientError

    actor = actor_context(db, auth)
    revision = db.scalar(
        select(QMSDocumentRevision)
        .where(
            QMSDocumentRevision.id == revision_id,
            QMSDocumentRevision.document_id == document_id,
            QMSDocumentRevision.tenant_id == actor.tenant_id,
        )
        .with_for_update()
    )
    if revision is None:
        raise HTTPException(404, "revision not found")
    doc = db.scalar(
        select(QMSDocument).where(
            QMSDocument.id == document_id, QMSDocument.tenant_id == actor.tenant_id
        )
    )
    if doc is None:
        raise HTTPException(404, "document not found")
    require_capability(db, "documents.author", doc.unit_id)
    if revision.status != "draft" or revision.file_state != "missing":
        raise HTTPException(409, "only draft revisions without a file accept uploads")
    if request.headers.get("content-type", "").split(";")[0].lower() != "application/pdf":
        raise HTTPException(415, "only PDF files are accepted")
    maximum = 20 * 1024 * 1024
    total = 0
    digest = hashlib.sha256()
    with tempfile.SpooledTemporaryFile(max_size=maximum, mode="w+b") as payload:
        async for chunk in request.stream():
            total += len(chunk)
            if total > maximum:
                raise HTTPException(413, "document exceeds 20 MiB")
            if chunk:
                digest.update(chunk)
                payload.write(chunk)
        payload.seek(0)
        if total < 8 or payload.read(5) != b"%PDF-":
            raise HTTPException(415, "file is not a valid PDF")
        payload.seek(0)
        try:
            verdict = scan(cast(BinaryIO, payload))
        except ScanUnavailable as error:
            raise HTTPException(503, "document security scan unavailable; retry upload") from error
        payload.seek(0)
        _reserve_upload_space(db, doc.unit_id, total)
        storage = get_object_storage()
        bucket = get_settings().s3_documents_bucket
        try:
            storage.create_bucket(bucket)
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") not in {
                "BucketAlreadyOwnedByYou",
                "BucketAlreadyExists",
            }:
                raise HTTPException(503, "private document storage unavailable") from error
        key = f"qms/{actor.tenant_id}/{doc.id}/{revision.id}/{uuid4().hex}"
        try:
            storage.put_object(bucket, key, cast(BinaryIO, payload))
        except Exception as error:
            with suppress(Exception):
                storage.delete_object(bucket, key)
            raise HTTPException(503, "private document storage unavailable") from error
    before = _rvalues(revision)
    revision.file_object_key = key
    revision.file_sha256 = digest.hexdigest()
    revision.file_size = total
    revision.file_media_type = "application/pdf"
    revision.file_state = "clean" if verdict is ScanVerdict.CLEAN else "rejected"
    revision.row_version += 1
    try:
        db.flush()
        _audit(
            db,
            actor,
            request.state.request_id,
            "revision.updated",
            revision.id,
            before,
            _rvalues(revision),
        )
        db.flush()
    except Exception:
        db.rollback()
        with suppress(Exception):
            storage.delete_object(bucket, key)
        raise
    # A connection failure here may leave the commit result unknown. Keep the
    # private object so a possibly committed revision never loses its content.
    db.commit()
    return {
        "revision_id": str(revision.id),
        "file_state": revision.file_state,
        "sha256": revision.file_sha256,
        "size": total,
    }


@router.get("/{document_id}/revisions/{revision_id}/file")
def download_revision_file(
    document_id: UUID, revision_id: UUID, db: DB, auth: Authenticated
) -> Response:
    actor = actor_context(db, auth)
    revision = db.scalar(
        select(QMSDocumentRevision).where(
            QMSDocumentRevision.id == revision_id,
            QMSDocumentRevision.document_id == document_id,
            QMSDocumentRevision.tenant_id == actor.tenant_id,
        )
    )
    if revision is None:
        raise HTTPException(404, "revision not found")
    doc = db.scalar(
        select(QMSDocument).where(
            QMSDocument.id == document_id, QMSDocument.tenant_id == actor.tenant_id
        )
    )
    if doc is None:
        raise HTTPException(404, "document not found")
    require_capability(db, "documents.read", doc.unit_id)
    if (
        revision.file_state != "clean"
        or revision.file_object_key is None
        or revision.file_sha256 is None
        or revision.file_size is None
    ):
        raise HTTPException(409, "revision file is not available for download")
    try:
        content = get_object_storage().get_object(
            get_settings().s3_documents_bucket, revision.file_object_key
        )
    except Exception as error:
        raise HTTPException(503, "private document storage unavailable") from error
    if (
        len(content) != revision.file_size
        or hashlib.sha256(content).hexdigest() != revision.file_sha256
    ):
        raise HTTPException(503, "stored document integrity check failed")
    return Response(
        content=content,
        media_type="application/pdf",
        headers={
            "Content-Disposition": 'attachment; filename="qms-document-revision.pdf"',
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox",
        },
    )
