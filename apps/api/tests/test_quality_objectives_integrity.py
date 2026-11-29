from __future__ import annotations

import os
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from test_module_operability_http_integrity import grant
from test_tenant_suspension_integrity import B_SITE, SITE, USERS, A, B, Boundary, context
from test_tenant_suspension_integrity import boundary as boundary

pytestmark = [
    pytest.mark.tenant_suspension_integrity,
    pytest.mark.skipif(
        "PMC_TEST_RUNTIME_DATABASE_URL" not in os.environ,
        reason="requires disposable PostgreSQL",
    ),
]
PATH = "/quality-objectives"


def _plan() -> dict[str, str]:
    return {
        "title": "Keep inspection turnaround within target",
        "indicator": "Mean inspection time",
        "measurement_unit": "hours",
        "baseline": "9.5000",
        "target": "8",
        "direction": "at_most",
        "owner_user_id": str(USERS["member"]),
        "alignment": "Quality policy, service commitments and customer delivery",
        "actions": "Review queue at the start of each shift",
        "resources": "Inspection workstation",
        "evaluation": "Weekly mean from time-stamped inspection records",
        "communication": "Review results in the weekly quality meeting",
        "due_on": (datetime.now(UTC).date() + timedelta(days=30)).isoformat(),
    }


def test_objective_history_holds_original_target_and_idempotent_measurement(
    boundary: Boundary,
) -> None:
    grant(boundary, "member", "context.read", "context.manage")
    grant(boundary, "admin", "context.read")
    unit = f"unit_id={SITE}"
    plan = _plan()
    first = boundary.call(
        "POST",
        f"{PATH}?{unit}",
        {"code": "OBJ-01", **plan},
        role="member",
        expected=201,
    )
    assert (first["row_version"], first["owner_name"]) == (1, "Synthetic member")
    assert boundary.call("GET", f"{PATH}?{unit}", role="admin")["can_manage"] is False
    boundary.call("POST", f"{PATH}?{unit}", {"code": "OBJ-01", **plan}, role="member", expected=409)
    route = f"{PATH}/{first['objective_id']}"
    now = datetime.now(UTC).date()
    measurement_id = uuid4()
    measurement = {
        "id": str(measurement_id),
        "expected_version": 1,
        "measured_on": now.isoformat(),
        "value": "7.25",
        "notes": "Synthetic weekly measurement",
    }
    measured_path = f"{route}/measurements?{unit}"
    first_result = boundary.call("POST", measured_path, measurement, role="member", expected=201)
    assert first_result["target_met"] and first_result["plan_version"] == 1
    assert first_result["target"] == "8.0000"
    second = boundary.call(
        "POST",
        f"{route}/versions?{unit}",
        {
            **plan,
            "expected_version": 1,
            "target": "7",
        },
        role="member",
        expected=201,
    )
    assert second["row_version"] == 2
    boundary.call(
        "POST",
        f"{route}/versions?{unit}",
        {
            **plan,
            "expected_version": 1,
        },
        role="member",
        expected=409,
    )
    assert (
        boundary.call("POST", measured_path, measurement, role="member", expected=201)
        == first_result
    )
    boundary.call("POST", measured_path, {**measurement, "value": "9"}, role="member", expected=409)
    boundary.call(
        "POST", measured_path, {**measurement, "id": str(uuid4())}, role="member", expected=409
    )
    new = {**measurement, "id": str(uuid4()), "expected_version": 2}
    assessment = boundary.call("POST", measured_path, new, role="member", expected=201)
    assert assessment["target"] == "7.0000" and not assessment["target_met"]
    assert boundary.call("GET", measured_path, role="admin")["items"] == [assessment, first_result]
    assert boundary.call("GET", f"{route}/versions?{unit}", role="member")["items"] == [
        second,
        first,
    ]

    boundary.call(
        "POST",
        f"{route}/versions?{unit}",
        {
            **plan,
            "expected_version": 2,
            "status": "retired",
        },
        role="member",
        expected=201,
    )
    assert boundary.call("GET", f"{PATH}?{unit}", role="member")["items"] == []
    assert (
        len(boundary.call("GET", f"{PATH}?{unit}&include_retired=true", role="member")["items"])
        == 1
    )
    boundary.call(
        "POST",
        measured_path,
        {**new, "id": str(uuid4()), "expected_version": 3},
        role="member",
        expected=409,
    )
    with boundary.admin.connect() as db:
        audit = db.execute(
            text("""
            SELECT action, actor_user_id, new_values FROM audit_events WHERE resource_id=:id
        """),
            {"id": measurement_id},
        ).one()
    assert audit.action == "quality_objective.measured" and audit.actor_user_id == USERS["member"]
    assert set(audit.new_values) == {"objective_id", "unit_id", "row_version"}
    with pytest.raises(DBAPIError, match="cannot discard quality objective history"):
        command.downgrade(Config("alembic.ini"), "0069_training_acknowledgments")
    assert boundary.call("GET", measured_path, role="admin")["items"] == [assessment, first_result]


def test_quality_objective_capabilities_are_bound_to_company_and_unit(boundary: Boundary) -> None:
    grant(boundary, "member", "context.read", "context.manage")
    unit = f"unit_id={SITE}"
    payload = {"code": "OBJ-02", **_plan()}
    for role in ("owner", "auditor"):
        boundary.call("GET", f"{PATH}?{unit}", role=role, expected=403)
    boundary.call("POST", f"{PATH}?unit_id={B_SITE}", payload, role="member", expected=403)
    grant(boundary, "admin", "context.read")
    boundary.call("POST", f"{PATH}?{unit}", payload, role="admin", expected=403)
    boundary.call(
        "POST",
        f"{PATH}?{unit}",
        {**payload, "owner_user_id": str(uuid4())},
        role="member",
        expected=409,
    )
    row = boundary.call("POST", f"{PATH}?{unit}", payload, role="member", expected=201)
    assert boundary.clients["member"].get(f"{PATH}?{unit}").headers["x-tenant-id"] == str(A)
    assert boundary.call("GET", f"{PATH}/owners?{unit}&search=member", role="member")[0][
        "user_id"
    ] == str(USERS["member"])
    with boundary.runtime.begin() as db:
        context(db, user=USERS["admin"], tenant=A)
        with pytest.raises(DBAPIError), db.begin_nested():
            db.execute(text("DELETE FROM qms_quality_objective_plans"))
    with boundary.runtime.begin() as db:
        context(db, user=USERS["owner"], tenant=B)
        result = db.scalar(
            text("SELECT count(*) FROM qms_quality_objective_plans WHERE objective_id=:id"),
            {"id": UUID(str(row["objective_id"]))},
        )
    assert result == 0
