"""Scoped plans and follow-up for measurable quality objectives."""

from __future__ import annotations

from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Annotated, Generic, Literal, TypeVar
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from pmc_api.audit_service import record_quality_objective
from pmc_api.auth import Authenticated, require_csrf
from pmc_api.database import get_db
from pmc_api.organization_service import OrganizationActor
from pmc_api.qms_access import actor_context, require_capability

router = APIRouter(prefix="/quality-objectives", tags=["quality-objectives"])
DB = Annotated[Session, Depends(get_db)]
Limit = Annotated[int, Query(ge=1, le=100)]
Offset = Annotated[int, Query(ge=0, le=100000)]
Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
Detail = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1200)]
Metric = Annotated[Decimal, Field(max_digits=16, decimal_places=4, allow_inf_nan=False)]
Version = Annotated[int, Field(strict=True, ge=1, lt=2147483647)]


class PlanInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: Label
    indicator: Label
    measurement_unit: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=32)
    ]
    baseline: Metric
    target: Metric
    direction: Literal["at_least", "at_most"]
    owner_user_id: UUID
    alignment: Detail
    actions: Detail
    resources: Detail
    evaluation: Detail
    communication: Detail
    due_on: date
    status: Literal["active", "retired"] = "active"

    @field_validator(
        "title",
        "indicator",
        "measurement_unit",
        "alignment",
        "actions",
        "resources",
        "evaluation",
        "communication",
    )
    @classmethod
    def no_nulls(cls, value: str) -> str:
        if any(char == "\x00" or "\ud800" <= char <= "\udfff" for char in value):
            raise ValueError("use valid text")
        return value


class NewPlan(PlanInput):
    code: Annotated[str, StringConstraints(pattern=r"^[A-Z0-9][A-Z0-9_-]{0,31}$")]


class RevisedPlan(PlanInput):
    expected_version: Version


class PlanView(PlanInput):
    model_config = ConfigDict(extra="ignore")

    id: UUID
    objective_id: UUID
    tenant_id: UUID
    unit_id: UUID
    code: str
    row_version: int
    owner_name: str
    created_at: datetime


class MeasurementInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: UUID
    expected_version: Version
    measured_on: date
    value: Metric
    notes: Annotated[str, StringConstraints(strip_whitespace=True, max_length=1200)] = ""

    @field_validator("notes")
    @classmethod
    def valid_notes(cls, value: str) -> str:
        return PlanInput.no_nulls(value)


class MeasurementView(BaseModel):
    id: UUID
    tenant_id: UUID
    unit_id: UUID
    objective_id: UUID
    measured_on: date
    value: Decimal
    notes: str
    plan_version: int
    target: Decimal
    direction: Literal["at_least", "at_most"]
    measurement_unit: str
    target_met: bool


ObjectiveItem = TypeVar("ObjectiveItem", bound=BaseModel)


class ObjectivePage(BaseModel, Generic[ObjectiveItem]):  # noqa: UP046 -- CI scanner syntax.
    items: list[ObjectiveItem]
    has_more: bool
    can_manage: bool


class OwnerOption(BaseModel):
    user_id: UUID
    display_name: str


def _actor(
    db: Session, auth: Authenticated, unit: UUID, response: Response, *, write: bool = False
) -> OrganizationActor:
    actor = actor_context(db, auth)
    require_capability(db, "context.read", unit)
    if write:
        require_capability(db, "context.manage", unit)
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["X-Tenant-ID"] = str(actor.tenant_id)
    return actor


def _can_manage(db: Session, unit: UUID) -> bool:
    return bool(
        db.scalar(text("SELECT public.qms_has_capability('context.manage', :unit)"), {"unit": unit})
    )


_LATEST = text("""
SELECT * FROM public.qms_quality_objective_plans
WHERE tenant_id=:tenant AND unit_id=:unit AND objective_id=:objective
ORDER BY row_version DESC LIMIT 1
""")


def _latest(db: Session, actor: OrganizationActor, unit: UUID, objective: UUID) -> PlanView:
    row = (
        db.execute(_LATEST, {"tenant": actor.tenant_id, "unit": unit, "objective": objective})
        .mappings()
        .one_or_none()
    )
    if row is None:
        raise HTTPException(404, "quality objective not found")
    return PlanView.model_validate(row)


@router.get("")
def list_objectives(
    unit_id: UUID,
    db: DB,
    auth: Authenticated,
    response: Response,
    include_retired: bool = False,
    limit: Limit = 25,
    offset: Offset = 0,
) -> ObjectivePage[PlanView]:
    actor = _actor(db, auth, unit_id, response)
    rows = (
        db.execute(
            text("""
        SELECT * FROM (
            SELECT DISTINCT ON (objective_id) * FROM public.qms_quality_objective_plans
            WHERE tenant_id=:tenant AND unit_id=:unit
            ORDER BY objective_id, row_version DESC
        ) current_plans
        WHERE :show_retired OR status='active'
        ORDER BY code, objective_id LIMIT :take OFFSET :skip
    """),
            {
                "tenant": actor.tenant_id,
                "unit": unit_id,
                "show_retired": include_retired,
                "take": limit + 1,
                "skip": offset,
            },
        )
        .mappings()
        .all()
    )
    return ObjectivePage(
        items=[PlanView.model_validate(row) for row in rows[:limit]],
        has_more=len(rows) > limit,
        can_manage=_can_manage(db, unit_id),
    )


@router.get("/owners")
def owners(
    unit_id: UUID,
    db: DB,
    auth: Authenticated,
    response: Response,
    search: Annotated[str, Query(max_length=120)] = "",
) -> list[OwnerOption]:
    _actor(db, auth, unit_id, response, write=True)
    rows = (
        db.execute(
            text("""
            SELECT user_id, display_name FROM public.organization_member_directory()
            WHERE strpos(lower(display_name), lower(:search)) > 0
            ORDER BY lower(display_name), user_id LIMIT 100
        """),
            {"search": search.strip()},
        )
        .mappings()
        .all()
    )
    return [OwnerOption.model_validate(row) for row in rows]


@router.get("/{objective_id}/versions")
def versions(
    objective_id: UUID,
    unit_id: UUID,
    db: DB,
    auth: Authenticated,
    response: Response,
    limit: Limit = 25,
    offset: Offset = 0,
) -> ObjectivePage[PlanView]:
    actor = _actor(db, auth, unit_id, response)
    _latest(db, actor, unit_id, objective_id)
    rows = (
        db.execute(
            text("""
        SELECT * FROM public.qms_quality_objective_plans
        WHERE tenant_id=:tenant AND unit_id=:unit AND objective_id=:objective
        ORDER BY row_version DESC LIMIT :take OFFSET :skip
    """),
            {
                "tenant": actor.tenant_id,
                "unit": unit_id,
                "objective": objective_id,
                "take": limit + 1,
                "skip": offset,
            },
        )
        .mappings()
        .all()
    )
    return ObjectivePage(
        items=[PlanView.model_validate(row) for row in rows[:limit]],
        has_more=len(rows) > limit,
        can_manage=_can_manage(db, unit_id),
    )


_PLAN_INSERT = text("""
INSERT INTO public.qms_quality_objective_plans (
    id, tenant_id, unit_id, objective_id, row_version, code, title, indicator, measurement_unit,
    baseline, target, direction, owner_user_id, alignment, actions, resources, evaluation,
    communication, due_on, status, created_by_user_id
) VALUES (
    :id, :tenant, :unit, :objective, :version, :code, :title, :indicator, :measurement_unit,
    :baseline, :target, :direction, :owner_user_id, :alignment, :actions, :resources, :evaluation,
    :communication, :due_on, :status, :user_id
) RETURNING *
""")


def _write_error(db: Session, exc: DBAPIError) -> None:
    db.rollback()
    args = getattr(exc.orig, "args", ())
    detail = args[0] if args and isinstance(args[0], dict) else {}
    code = getattr(exc.orig, "sqlstate", None) or detail.get("C")
    if code in {"23503", "23505", "23514"}:
        raise HTTPException(409, "the objective or its current plan changed") from exc
    if code == "42501":
        raise HTTPException(403, "quality objective authorization changed") from exc
    raise exc


def _audit(
    db: Session,
    actor: OrganizationActor,
    request: Request,
    *,
    action: str,
    resource_id: UUID,
    objective: UUID,
    unit: UUID,
    version: int,
) -> None:
    record_quality_objective(
        db,
        action=action,
        tenant_id=actor.tenant_id,
        actor_user_id=actor.user_id,
        actor_display_name=actor.display_name,
        actor_role=actor.role,
        resource_id=resource_id,
        request_id=request.state.request_id,
        objective_id=objective,
        unit_id=unit,
        row_version=version,
    )


def _record_plan(
    db: Session,
    actor: OrganizationActor,
    request: Request,
    unit: UUID,
    objective: UUID,
    version: int,
    code: str,
    body: PlanInput,
) -> PlanView:
    try:
        row = (
            db.execute(
                _PLAN_INSERT,
                {
                    **body.model_dump(exclude={"code", "expected_version"}),
                    "id": uuid4(),
                    "tenant": actor.tenant_id,
                    "unit": unit,
                    "objective": objective,
                    "version": version,
                    "code": code,
                    "user_id": actor.user_id,
                },
            )
            .mappings()
            .one()
        )
        result = PlanView.model_validate(row)
        _audit(
            db,
            actor,
            request,
            action="quality_objective.created" if version == 1 else "quality_objective.revised",
            resource_id=objective,
            objective=objective,
            unit=unit,
            version=version,
        )
        db.commit()
        return result
    except DBAPIError as exc:
        _write_error(db, exc)
        raise


@router.post("", status_code=201, dependencies=[Depends(require_csrf)])
def create(
    unit_id: UUID,
    body: NewPlan,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> PlanView:
    actor = _actor(db, auth, unit_id, response, write=True)
    if body.status != "active":
        raise HTTPException(422, "new objectives start active")
    return _record_plan(db, actor, request, unit_id, uuid4(), 1, body.code, body)


@router.post("/{objective_id}/versions", status_code=201, dependencies=[Depends(require_csrf)])
def revise(
    objective_id: UUID,
    unit_id: UUID,
    body: RevisedPlan,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> PlanView:
    actor = _actor(db, auth, unit_id, response, write=True)
    latest = _latest(db, actor, unit_id, objective_id)
    if body.expected_version != latest.row_version:
        raise HTTPException(409, "the objective plan changed")
    return _record_plan(
        db, actor, request, unit_id, objective_id, latest.row_version + 1, latest.code, body
    )


_MEASUREMENT_COLUMNS = """
SELECT m.*, p.row_version AS plan_version, p.target, p.direction, p.measurement_unit,
       CASE WHEN p.direction='at_least' THEN m.value >= p.target ELSE m.value <= p.target END
         AS target_met
FROM public.qms_quality_objective_measurements AS m
JOIN public.qms_quality_objective_plans AS p ON p.id=m.plan_id AND p.tenant_id=m.tenant_id
WHERE m.tenant_id=:tenant AND m.unit_id=:unit AND m.objective_id=:objective
"""


@router.get("/{objective_id}/measurements")
def measurements(
    objective_id: UUID,
    unit_id: UUID,
    db: DB,
    auth: Authenticated,
    response: Response,
    limit: Limit = 25,
    offset: Offset = 0,
) -> ObjectivePage[MeasurementView]:
    actor = _actor(db, auth, unit_id, response)
    _latest(db, actor, unit_id, objective_id)
    rows = (
        db.execute(
            text(
                _MEASUREMENT_COLUMNS  # noqa: S608 -- fixed SQL and bound arguments.
                + "ORDER BY m.measured_on DESC, m.created_at DESC, m.id LIMIT :take OFFSET :skip"
            ),
            {
                "tenant": actor.tenant_id,
                "unit": unit_id,
                "objective": objective_id,
                "take": limit + 1,
                "skip": offset,
            },
        )
        .mappings()
        .all()
    )
    return ObjectivePage(
        items=[MeasurementView.model_validate(row) for row in rows[:limit]],
        has_more=len(rows) > limit,
        can_manage=_can_manage(db, unit_id),
    )


@router.post("/{objective_id}/measurements", status_code=201, dependencies=[Depends(require_csrf)])
def measure(
    objective_id: UUID,
    unit_id: UUID,
    body: MeasurementInput,
    request: Request,
    response: Response,
    db: DB,
    auth: Authenticated,
) -> MeasurementView:
    actor = _actor(db, auth, unit_id, response, write=True)
    key = {"tenant": actor.tenant_id, "unit": unit_id, "objective": objective_id, "id": body.id}
    statement = text(_MEASUREMENT_COLUMNS + "AND m.id=:id")  # noqa: S608 -- fixed SQL.
    existing = db.execute(statement, key).mappings().one_or_none()
    if existing is not None:
        if (
            existing["plan_version"],
            existing["measured_on"],
            existing["value"],
            existing["notes"],
        ) != (body.expected_version, body.measured_on, body.value, body.notes):
            raise HTTPException(409, "measurement identifier is already in use")
        return MeasurementView.model_validate(existing)
    plan = _latest(db, actor, unit_id, objective_id)
    if body.expected_version != plan.row_version or plan.status != "active":
        raise HTTPException(409, "measurements require the current active plan")
    if body.measured_on > datetime.now(UTC).date():
        raise HTTPException(422, "measurement date cannot be in the future")
    try:
        db.execute(
            text("""
            INSERT INTO public.qms_quality_objective_measurements
                (id, tenant_id, unit_id, objective_id, plan_id, measured_on, value, notes,
                 created_by_user_id)
            VALUES (:id, :tenant, :unit, :objective, :plan, :measured_on, :value, :notes, :user_id)
        """),
            {
                **key,
                "plan": plan.id,
                "measured_on": body.measured_on,
                "value": body.value,
                "notes": body.notes,
                "user_id": actor.user_id,
            },
        )
        result = MeasurementView.model_validate(db.execute(statement, key).mappings().one())
        _audit(
            db,
            actor,
            request,
            action="quality_objective.measured",
            resource_id=body.id,
            objective=objective_id,
            unit=unit_id,
            version=plan.row_version,
        )
        db.commit()
        return result
    except DBAPIError as exc:
        _write_error(db, exc)
        raise
