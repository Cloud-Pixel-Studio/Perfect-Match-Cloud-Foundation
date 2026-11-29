from __future__ import annotations

import os
from concurrent.futures import ThreadPoolExecutor
from typing import Any
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from test_customer_requirement_integrity import decision, offering
from test_module_operability_http_integrity import grant
from test_tenant_suspension_integrity import B_SITE, SITE, USERS, A, B, Boundary, context
from test_tenant_suspension_integrity import boundary as boundary

pytestmark = [
    pytest.mark.tenant_suspension_integrity,
    pytest.mark.skipif(
        "PMC_TEST_RUNTIME_DATABASE_URL" not in os.environ, reason="requires disposable PostgreSQL"
    ),
]
CUSTOMERS = "/customer-requirements"
SCOPE = f"?unit_id={SITE}"
SOURCE = "customer_requirements.read"
READ = "design_development.read"
MANAGE = "design_development.manage"
APPROVE = "design_development.approve"


def customer(boundary: Boundary, *, approve: bool = True) -> str:
    grant(boundary, "member", SOURCE, "customer_requirements.manage", READ, MANAGE, APPROVE)
    grant(boundary, "admin", SOURCE, "customer_requirements.review", READ, APPROVE)
    grant(boundary, "auditor", SOURCE, READ)
    identifier = uuid4()
    boundary.call(
        "POST",
        CUSTOMERS + SCOPE,
        {"requirement_id": str(identifier), **offering()},
        role="member",
        expected=201,
    )
    path = f"{CUSTOMERS}/{identifier}"
    if approve:
        boundary.call("POST", path + "/decision" + SCOPE, decision(1), role="admin", expected=201)
    return path


def fields(source: int = 2) -> dict[str, Any]:
    return {
        "title": "Inspection service design",
        "source_version": source,
        "notes": {
            "stages": "Plan, demonstrate and confirm the inspection process within this quarter.",
            "responsibilities": "Quality prepares the plan and operations reviews it.",
            "resources_interfaces": "One inspector and calibrated gauges for operations.",
            "participation_delivery": "Customer observes the trial and receives a signed report.",
            "records": "Retain the control outcomes and the approved version.",
            "functional_performance": "Verify the quantity and issue the inspection report.",
            "prior_designs": "Use the lessons from the previous inspection pilot.",
            "legal_regulatory": "The internal assessment found no additional local requirement.",
            "standards": "Apply the agreed inspection sampling procedure.",
            "failure_consequences": "A missed defect could delay release at the customer site.",
            "conflicts": "The customer confirmed a revised deadline.",
            "input_alignment": "The instruction covers inspection and reporting requirements.",
            "handoff": "Operations receives the work instruction and report template.",
            "acceptance": "Use the documented limits and confirm gauge calibration.",
            "safe_use": "Maintain safe handling and safe use of inspection equipment.",
        },
        "controls": {
            "review": {"result": "passed", "evidence": "Review minutes RD-1"},
            "verification": {"result": "passed", "evidence": "Requirements comparison VF-1"},
            "validation": {"result": "passed", "evidence": "Service pilot VA-1"},
        },
    }


def draft(boundary: Boundary, path: str, data: dict[str, Any] | None = None) -> str:
    identifier = uuid4()
    boundary.call(
        "POST",
        path + SCOPE,
        {"design_id": str(identifier), "reference": "DS-01", **(data or fields())},
        role="member",
        expected=201,
    )
    return f"{path}/{identifier}"


def review(version: int, value: str = "approved") -> dict[str, Any]:
    return {
        "expected_version": version,
        "decision": value,
        "decision_note": "Independent technical decision.",
    }


def test_independent_approval_requires_all_three_controls_and_the_complete_baseline(
    boundary: Boundary,
) -> None:
    root = customer(boundary, approve=False)
    path = root + "/designs"
    assert boundary.call("GET", path + SCOPE, role="auditor")["approved_source_version"] is None
    boundary.call(
        "POST",
        path + SCOPE,
        {"design_id": str(uuid4()), "reference": "DS-01", **fields(1)},
        role="member",
        expected=409,
    )
    boundary.call("POST", root + "/decision" + SCOPE, decision(1), role="admin", expected=201)
    record = draft(boundary, path, {**fields(), "notes": {}, "controls": {}})
    boundary.call("POST", record + "/decision" + SCOPE, review(1), role="admin", expected=409)
    returned = boundary.call(
        "POST",
        record + "/decision" + SCOPE,
        review(1, "changes_requested"),
        role="admin",
        expected=201,
    )
    assert returned["status"] == "changes_requested"
    failed = fields()
    failed["controls"]["validation"] = {"result": "failed", "evidence": "Service pilot VA-1"}
    boundary.call(
        "POST",
        record + "/versions" + SCOPE,
        {**failed, "expected_version": 2},
        role="member",
        expected=422,
    )
    failed["controls"]["validation"]["actions"] = "Update the checklist and repeat the trial."
    boundary.call(
        "POST",
        record + "/versions" + SCOPE,
        {**failed, "expected_version": 2},
        role="member",
        expected=201,
    )
    boundary.call("POST", record + "/decision" + SCOPE, review(3), role="admin", expected=409)
    revised = fields()
    revised["controls"]["validation"]["evidence"] = "Repeated service pilot VA-2"
    boundary.call(
        "POST",
        record + "/versions" + SCOPE,
        {**revised, "expected_version": 3},
        role="member",
        expected=201,
    )
    assert not boundary.call("GET", path + SCOPE, role="member")["items"][0]["can_review"]
    assert boundary.call("GET", path + SCOPE, role="admin")["items"][0]["approval_ready"]
    boundary.call("POST", record + "/decision" + SCOPE, review(4), role="member", expected=409)
    boundary.call("POST", record + "/decision" + SCOPE, review(4), role="auditor", expected=403)
    response = boundary.clients["admin"].post(
        record + "/decision" + SCOPE,
        json=review(4),
        headers={"X-CSRF-Token": ""},
    )
    assert response.status_code == 403
    approved = boundary.call(
        "POST", record + "/decision" + SCOPE, review(4), role="admin", expected=201
    )
    assert (
        approved["status"],
        approved["row_version"],
        approved["source_version"],
        approved["actor_name"],
    ) == (
        "approved",
        5,
        2,
        "Synthetic admin",
    )
    history = boundary.call("GET", record + "/versions" + SCOPE, role="auditor")["items"]
    assert [row["row_version"] for row in history] == [5, 4, 3, 2, 1]
    assert (
        history[2]["controls"]["validation"]["actions"]
        == "Update the checklist and repeat the trial."
    )
    with boundary.admin.connect() as db:
        events = db.execute(
            text("""
            SELECT action, actor_user_id, new_values FROM audit_events
            WHERE resource_id=CAST(:id AS uuid) ORDER BY occurred_at
        """),
            {"id": approved["design_id"]},
        ).all()
    assert [event.action for event in events] == [
        "design_development.created",
        "design_development.returned",
        "design_development.revised",
        "design_development.revised",
        "design_development.approved",
    ]
    assert events[-1].actor_user_id == USERS["admin"]
    assert set(events[-1].new_values) == {
        "unit_id",
        "requirement_id",
        "source_version",
        "row_version",
    }
    with pytest.raises(DBAPIError, match="cannot discard design development history"):
        command.downgrade(Config("alembic.ini"), "0073_operational_releases")


def test_a_new_customer_baseline_requires_change_impact_and_fresh_controls(
    boundary: Boundary,
) -> None:
    root = customer(boundary)
    path = root + "/designs"
    record = draft(boundary, path)
    boundary.call("POST", record + "/decision" + SCOPE, review(1), role="admin", expected=201)
    boundary.call(
        "POST",
        record + "/versions" + SCOPE,
        {**fields(), "expected_version": 2},
        role="member",
        expected=409,
    )
    boundary.call(
        "POST",
        record + "/versions" + SCOPE,
        {**fields(), "expected_version": 2, "controls": {}},
        role="member",
        expected=201,
    )
    boundary.call(
        "POST",
        root + "/versions" + SCOPE,
        {
            **offering(),
            "expected_version": 2,
            "change_reason": "New delivery model",
            "document_updates": "Updated offer",
        },
        role="member",
        expected=201,
    )
    boundary.call("POST", root + "/decision" + SCOPE, decision(3), role="admin", expected=201)
    boundary.call("POST", record + "/decision" + SCOPE, review(3), role="admin", expected=409)
    revised = fields(4)
    revised["notes"].update(
        {"change_reason": "New delivery model", "conformity_impact": "Update the report handoff"}
    )
    boundary.call(
        "POST",
        record + "/versions" + SCOPE,
        {**revised, "expected_version": 3},
        role="member",
        expected=409,
    )
    rebased = boundary.call(
        "POST",
        record + "/versions" + SCOPE,
        {**revised, "expected_version": 3, "controls": {}},
        role="member",
        expected=201,
    )
    assert rebased["source_version"] == 4 and rebased["is_change"] and rebased["cycle"] == 2
    boundary.call(
        "POST",
        record + "/versions" + SCOPE,
        {**revised, "expected_version": 4},
        role="member",
        expected=201,
    )
    boundary.call("POST", record + "/decision" + SCOPE, review(5), role="admin", expected=409)
    revised["notes"]["preventive_actions"] = "Check the new handoff in a supervised trial."
    boundary.call(
        "POST",
        record + "/versions" + SCOPE,
        {**revised, "expected_version": 5},
        role="member",
        expected=201,
    )
    item = boundary.call("GET", path + SCOPE, role="admin")["items"][0]
    assert item["approved_version"] == 2 and item["approval_ready"]
    approved = boundary.call(
        "POST", record + "/decision" + SCOPE, review(6), role="admin", expected=201
    )
    assert approved["source_version"] == 4
    history = boundary.call("GET", record + "/versions" + SCOPE, role="auditor")["items"]
    assert next(row for row in history if row["row_version"] == 2)["source_version"] == 2


def test_permissions_and_concurrent_design_decisions(boundary: Boundary) -> None:
    root = customer(boundary)
    path = root + "/designs"
    record = draft(boundary, path)
    boundary.call("GET", path + SCOPE, expected=403)
    boundary.call("GET", f"{path}?unit_id={B_SITE}", role="member", expected=403)
    with ThreadPoolExecutor(max_workers=2) as pool:
        revise = pool.submit(
            boundary.clients["member"].post,
            record + "/versions" + SCOPE,
            json={**fields(), "expected_version": 1},
        )
        approve = pool.submit(
            boundary.clients["admin"].post,
            record + "/decision" + SCOPE,
            json=review(1),
        )
        assert sorted([revise.result().status_code, approve.result().status_code]) == [201, 409]
    assert [
        row["row_version"]
        for row in boundary.call("GET", record + "/versions" + SCOPE, role="auditor")["items"]
    ] == [2, 1]
    with boundary.admin.connect() as db:
        grant_id = db.scalar(
            text("SELECT id FROM qms_access_grants WHERE user_id=:user AND capability=:cap"),
            {"user": USERS["auditor"], "cap": READ},
        )
    boundary.call("POST", f"/qms-access/grants/{grant_id}/revoke")
    assert not boundary.call("GET", CUSTOMERS + SCOPE, role="auditor")["can_read_designs"]
    boundary.call("GET", path + SCOPE, role="auditor", expected=403)
    with boundary.runtime.begin() as db:
        context(db, user=USERS["member"], tenant=A)
        assert not db.scalar(
            text("SELECT has_table_privilege(current_user,:table,'UPDATE,DELETE,TRUNCATE')"),
            {"table": "qms_design_versions"},
        )
        context(db, user=USERS["owner"], tenant=B)
        assert db.scalar(text("SELECT count(*) FROM qms_design_versions")) == 0
