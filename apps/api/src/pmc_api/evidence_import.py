"""Apply imported evidence only to untouched drafts of one control implementation."""

from __future__ import annotations

import hashlib
from datetime import UTC, datetime
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)
from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from pmc_api.auth import Authenticated, require_csrf
from pmc_api.control_instance_evidence import audit_values, record
from pmc_api.database import get_db
from pmc_api.models import QMSControlInstance, QMSControlInstanceEvidence
from pmc_api.organization_service import OrganizationActor
from pmc_api.qms_access import actor_context, require_capability

router = APIRouter(
    prefix="/control-instance-evidence/import-batches", tags=["control-instance-evidence"]
)
DB = Annotated[Session, Depends(get_db)]
SourceSystem = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]
SourceKey = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
Summary = Annotated[str, StringConstraints(strip_whitespace=True, max_length=4000)]
CONFLICT = "evidence import conflicts with the destination or source provenance"


class EvidenceImportRow(BaseModel):
    model_config = ConfigDict(extra="forbid")

    evidence_id: UUID
    source_id: SourceKey
    source_control: SourceKey
    evidence_summary: Summary = ""
    document_id: UUID | None = None
    document_revision_id: UUID | None = None

    @field_validator("source_id", "source_control")
    @classmethod
    def plain_source(cls, value: str) -> str:
        if not value.isprintable():
            raise ValueError("use printable source labels")
        return value

    @field_validator("evidence_summary")
    @classmethod
    def valid_summary(cls, value: str) -> str:
        if any(not char.isprintable() and char not in "\n\r\t" for char in value):
            raise ValueError("use valid evidence text")
        return value

    @model_validator(mode="after")
    def required_content(self) -> EvidenceImportRow:
        if (self.document_id is None) != (self.document_revision_id is None):
            raise ValueError("select both a controlled document and its revision")
        if not self.evidence_summary and self.document_revision_id is None:
            raise ValueError("add a summary or a released controlled revision")
        return self


class EvidenceImportBatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    batch_id: UUID
    unit_id: UUID
    control_instance_id: UUID
    source_system: SourceSystem
    rows: Annotated[list[EvidenceImportRow], Field(min_length=1, max_length=50)]

    @field_validator("source_system")
    @classmethod
    def plain_source(cls, value: str) -> str:
        if not value.isprintable():
            raise ValueError("use a printable source system")
        return value

    @model_validator(mode="after")
    def unique_rows(self) -> EvidenceImportBatch:
        if len({row.source_id for row in self.rows}) != len(self.rows):
            raise ValueError("source identifiers must be unique within a batch")
        if len({row.evidence_id for row in self.rows}) != len(self.rows):
            raise ValueError("destination evidence must be unique within a batch")
        return self


class EvidenceImportEntry(BaseModel):
    ordinal: int
    source_system: str
    source_id: str
    source_control: str
    evidence_id: UUID


class EvidenceImportReceipt(BaseModel):
    batch_id: UUID
    unit_id: UUID
    control_instance_id: UUID
    entries: list[EvidenceImportEntry]


_READ = text("""
    SELECT ordinal, source_system, source_id, source_control, evidence_id,
           control_instance_id, payload_sha256
    FROM public.qms_evidence_import_entries
    WHERE tenant_id=:tenant AND unit_id=:unit AND actor_user_id=:actor AND batch_id=:batch
    ORDER BY ordinal
""")
_INSERT = text("""
    INSERT INTO public.qms_evidence_import_entries (
        tenant_id, unit_id, actor_user_id, batch_id, ordinal, control_instance_id,
        evidence_id, source_system, source_id, source_control, payload_sha256
    ) VALUES (
        :tenant, :unit, :actor, :batch, :ordinal, :instance,
        :evidence_id, :source_system, :source_id, :source_control, :digest
    )
""")


def _scope(
    db: Session, authenticated: Authenticated, unit_id: UUID, response: Response
) -> OrganizationActor:
    actor = actor_context(db, authenticated)
    for capability in ("projects.manage", "control_instances.manage"):
        require_capability(db, capability, unit_id)
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["X-Tenant-ID"] = str(actor.tenant_id)
    return actor


def _params(actor: OrganizationActor, unit_id: UUID, batch_id: UUID) -> dict[str, UUID]:
    return {"tenant": actor.tenant_id, "unit": unit_id, "actor": actor.user_id, "batch": batch_id}


@router.get("/{batch_id}", response_model=EvidenceImportReceipt)
def get_evidence_import(
    batch_id: UUID,
    unit_id: UUID,
    response: Response,
    db: DB,
    authenticated: Authenticated,
) -> EvidenceImportReceipt:
    actor = _scope(db, authenticated, unit_id, response)
    rows = db.execute(_READ, _params(actor, unit_id, batch_id)).mappings().all()
    if not rows:
        raise HTTPException(404, "evidence import batch not found")
    return EvidenceImportReceipt(
        batch_id=batch_id,
        unit_id=unit_id,
        control_instance_id=rows[0]["control_instance_id"],
        entries=[EvidenceImportEntry.model_validate(row) for row in rows],
    )


def _lock_drafts(
    db: Session, actor: OrganizationActor, body: EvidenceImportBatch
) -> dict[UUID, QMSControlInstanceEvidence]:
    # Hold the same parent lock as the existing edit / submit commands.
    parent = db.scalar(
        select(QMSControlInstance.id)
        .where(
            QMSControlInstance.id == body.control_instance_id,
            QMSControlInstance.tenant_id == actor.tenant_id,
            QMSControlInstance.unit_id == body.unit_id,
            QMSControlInstance.status == "active",
        )
        .with_for_update()
    )
    if parent is None:
        raise HTTPException(409, CONFLICT)
    rows = db.scalars(
        select(QMSControlInstanceEvidence)
        .where(
            QMSControlInstanceEvidence.tenant_id == actor.tenant_id,
            QMSControlInstanceEvidence.unit_id == body.unit_id,
            QMSControlInstanceEvidence.control_instance_id == parent,
            QMSControlInstanceEvidence.id.in_([row.evidence_id for row in body.rows]),
        )
        .order_by(QMSControlInstanceEvidence.id)
        .with_for_update()
    ).all()
    if len(rows) != len(body.rows) or any(
        row.status != "draft"
        or row.row_version != 1
        or row.evidence_summary
        or row.document_id is not None
        for row in rows
    ):
        raise HTTPException(409, CONFLICT)
    return {row.id: row for row in rows}


@router.post(
    "",
    response_model=EvidenceImportReceipt,
    status_code=201,
    responses={200: {"model": EvidenceImportReceipt, "description": "Existing receipt"}},
    dependencies=[Depends(require_csrf)],
)
def create_evidence_import(
    body: EvidenceImportBatch,
    request: Request,
    response: Response,
    db: DB,
    authenticated: Authenticated,
) -> EvidenceImportReceipt:
    actor = _scope(db, authenticated, body.unit_id, response)
    params = _params(actor, body.unit_id, body.batch_id)
    digest = hashlib.sha256(body.model_dump_json().encode()).hexdigest()
    key = f"evidence-import:{actor.tenant_id}:{body.unit_id}:{actor.user_id}:{body.batch_id}"
    try:
        db.execute(text("SELECT pg_advisory_xact_lock(hashtextextended(:key,0))"), {"key": key})
        existing = db.execute(_READ, params).mappings().all()
        if existing:
            if len(existing) != len(body.rows) or any(
                row["payload_sha256"] != digest for row in existing
            ):
                raise HTTPException(409, "batch identifier was already used with different data")
            response.status_code = 200
            return EvidenceImportReceipt(
                batch_id=body.batch_id,
                unit_id=body.unit_id,
                control_instance_id=body.control_instance_id,
                entries=[EvidenceImportEntry.model_validate(row) for row in existing],
            )
        if any(row.document_revision_id is not None for row in body.rows):
            require_capability(db, "documents.read", body.unit_id)
        drafts = _lock_drafts(db, actor, body)
        entries = []
        now = datetime.now(UTC)
        for ordinal, item in enumerate(body.rows, 1):
            row = drafts[item.evidence_id]
            before = audit_values(row)
            row.evidence_summary = item.evidence_summary
            row.document_id = item.document_id
            row.document_revision_id = item.document_revision_id
            row.row_version += 1
            row.updated_at = now
            db.flush()
            entry = EvidenceImportEntry(
                ordinal=ordinal,
                source_system=body.source_system,
                source_id=item.source_id,
                source_control=item.source_control,
                evidence_id=row.id,
            )
            db.execute(
                _INSERT,
                {
                    **params,
                    **entry.model_dump(),
                    "instance": body.control_instance_id,
                    "digest": digest,
                },
            )
            record(
                db,
                actor,
                request.state.request_id,
                row,
                "control_instance_evidence.updated",
                before,
            )
            entries.append(entry)
        db.commit()
    except DBAPIError as error:
        db.rollback()
        args = getattr(error.orig, "args", ())
        detail = args[0] if args and isinstance(args[0], dict) else {}
        state = getattr(error.orig, "sqlstate", None) or detail.get("C")
        if state == "42501":
            raise HTTPException(403, "evidence import authority changed") from error
        if state in {"23503", "23505", "23514"}:
            raise HTTPException(409, CONFLICT) from error
        if state in {"40001", "40P01"}:
            raise HTTPException(
                503, "concurrent change interrupted the import; retry the same batch"
            ) from error
        raise
    except Exception:
        db.rollback()
        raise
    return EvidenceImportReceipt(
        batch_id=body.batch_id,
        unit_id=body.unit_id,
        control_instance_id=body.control_instance_id,
        entries=entries,
    )
