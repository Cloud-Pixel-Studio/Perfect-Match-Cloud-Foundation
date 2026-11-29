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
from test_customer_requirement_integrity import communication, decision, offering
from test_module_operability_http_integrity import grant
from test_tenant_suspension_integrity import B_SITE, SITE, USERS, A, B, Boundary, context
from test_tenant_suspension_integrity import boundary as boundary

pytestmark = [
    pytest.mark.tenant_suspension_integrity,
    pytest.mark.skipif(
        "PMC_TEST_RUNTIME_DATABASE_URL" not in os.environ, reason="requires disposable PostgreSQL"
    ),
]
BASE = "/customer-requirements"
SCOPE = f"?unit_id={SITE}"
SOURCE = "customer_requirements.read"
READ = "product_releases.read"
MANAGE = "product_releases.manage"
AUTHORIZE = "product_releases.authorize"


def requirements(boundary: Boundary, *, approve: bool = True) -> str:
    grant(boundary, "member", SOURCE, "customer_requirements.manage", READ, MANAGE, AUTHORIZE)
    grant(boundary, "admin", SOURCE, "customer_requirements.review", READ, AUTHORIZE)
    grant(boundary, "auditor", SOURCE, READ)
    identifier = str(uuid4())
    boundary.call(
        "POST",
        BASE + SCOPE,
        {"requirement_id": identifier, **offering()},
        role="member",
        expected=201,
    )
    path = f"{BASE}/{identifier}"
    if approve:
        boundary.call("POST", f"{path}/decision{SCOPE}", decision(1), role="admin", expected=201)
    return path


def plan(reference: str = "Shipment A-25", *, result: str = "passed") -> dict[str, Any]:
    return {
        "delivery_reference": reference,
        "delivery_scope": "Customer inspection records and 500 returned units.",
        "checks": [
            {
                "stage": "Final inspection",
                "criterion": "Packing list matches all inspected lots.",
                "result": result,
                "evidence": "Inspection worksheet QA-80" if result != "pending" else None,
            }
        ],
    }


def release_draft(
    boundary: Boundary,
    path: str,
    *,
    version: int = 2,
    payload: dict[str, Any] | None = None,
) -> str:
    identifier = str(uuid4())
    boundary.call(
        "POST",
        path + SCOPE,
        {"release_id": identifier, "source_version": version, **(payload or plan())},
        role="member",
        expected=201,
    )
    return f"{path}/{identifier}"


def release_decision(version: int, value: str = "authorized") -> dict[str, Any]:
    return {
        "expected_version": version,
        "decision": value,
        "decision_note": "Independent release decision.",
    }


def test_release_requires_independent_authorization_and_passing_evidence(
    boundary: Boundary,
) -> None:
    customer = requirements(boundary, approve=False)
    path = customer + "/releases"
    assert boundary.call("GET", path + SCOPE, role="auditor")["approved_version"] is None
    assert boundary.call("GET", BASE + SCOPE, role="auditor")["can_read_releases"]
    boundary.call(
        "POST",
        path + SCOPE,
        {"release_id": str(uuid4()), "source_version": 1, **plan()},
        role="member",
        expected=409,
    )
    boundary.call("POST", customer + "/decision" + SCOPE, decision(1), role="admin", expected=201)
    draft = release_draft(boundary, path, payload=plan(result="pending"))
    boundary.call(
        "POST", draft + "/decision" + SCOPE, release_decision(1), role="admin", expected=409
    )
    evidence_missing = plan()
    evidence_missing["checks"][0]["evidence"] = None
    boundary.call(
        "POST",
        draft + "/versions" + SCOPE,
        {**evidence_missing, "expected_version": 1},
        role="member",
        expected=422,
    )
    boundary.call(
        "POST",
        draft + "/versions" + SCOPE,
        {**plan(), "expected_version": 1},
        role="member",
        expected=201,
    )
    assert not boundary.call("GET", path + SCOPE, role="member")["items"][0]["can_authorize"]
    boundary.call(
        "POST", draft + "/decision" + SCOPE, release_decision(2), role="member", expected=409
    )
    boundary.call(
        "POST", draft + "/decision" + SCOPE, release_decision(2), role="auditor", expected=403
    )
    assert boundary.call("GET", path + SCOPE, role="admin")["items"][0]["can_authorize"]
    response = boundary.clients["admin"].post(
        draft + "/decision" + SCOPE,
        json=release_decision(2),
        headers={"X-CSRF-Token": ""},
    )
    assert response.status_code == 403
    authorized = boundary.call(
        "POST", draft + "/decision" + SCOPE, release_decision(2), role="admin", expected=201
    )
    assert (authorized["row_version"], authorized["source_version"], authorized["actor_name"]) == (
        3,
        2,
        "Synthetic admin",
    )
    assert authorized["checks"] == plan()["checks"]
    boundary.call(
        "POST",
        draft + "/versions" + SCOPE,
        {**plan(), "expected_version": 3},
        role="member",
        expected=409,
    )
    assert [
        row["row_version"]
        for row in boundary.call("GET", draft + "/versions" + SCOPE, role="auditor")["items"]
    ] == [3, 2, 1]
    duplicate = release_draft(boundary, path, payload=plan("shipment a-25"))
    boundary.call(
        "POST", duplicate + "/decision" + SCOPE, release_decision(1), role="admin", expected=409
    )
    with boundary.admin.connect() as db:
        events = db.execute(
            text("""
            SELECT action, actor_user_id, new_values FROM audit_events
            WHERE resource_id=CAST(:id AS uuid) ORDER BY occurred_at
        """),
            {"id": authorized["release_id"]},
        ).all()
    assert [item.action for item in events] == [
        "product_release.created",
        "product_release.revised",
        "product_release.authorized",
    ]
    assert events[-1].actor_user_id == USERS["admin"]
    assert set(events[-1].new_values) == {
        "unit_id",
        "requirement_id",
        "source_version",
        "row_version",
    }
    with pytest.raises(DBAPIError, match="cannot discard operational release history"):
        command.downgrade(Config("alembic.ini"), "0072_customer_requirements")


def test_release_rechecks_the_approved_source_and_communication(boundary: Boundary) -> None:
    customer = requirements(boundary)
    path = customer + "/releases"
    superseded = release_draft(boundary, path)
    amended = {
        **offering(),
        "expected_version": 2,
        "change_reason": "New packaging",
        "document_updates": "Work instruction WI-8 revision C",
    }
    boundary.call("POST", customer + "/versions" + SCOPE, amended, role="member", expected=201)
    assert boundary.call("GET", path + SCOPE, role="admin")["approved_version"] == 2
    boundary.call("POST", customer + "/decision" + SCOPE, decision(3), role="admin", expected=201)
    boundary.call(
        "POST", superseded + "/decision" + SCOPE, release_decision(1), role="admin", expected=409
    )
    boundary.call(
        "POST",
        superseded + "/versions" + SCOPE,
        {**plan(), "expected_version": 1},
        role="member",
        expected=409,
    )
    boundary.call(
        "POST",
        superseded + "/decision" + SCOPE,
        release_decision(1, "cancelled"),
        role="member",
        expected=201,
    )
    candidate = release_draft(boundary, path, version=4)
    boundary.call(
        "POST", candidate + "/decision" + SCOPE, release_decision(1), role="admin", expected=409
    )
    boundary.call(
        "POST",
        customer + "/communications" + SCOPE,
        communication(4, "changes_distributed"),
        role="member",
        expected=201,
    )
    approved = boundary.call(
        "POST", candidate + "/decision" + SCOPE, release_decision(1), role="admin", expected=201
    )
    assert approved["source_version"] == 4
    assert boundary.call("GET", path + SCOPE, role="auditor")["approved_source_communicated"]


def test_release_scope_and_concurrency(boundary: Boundary) -> None:
    customer = requirements(boundary)
    path = customer + "/releases"
    draft = release_draft(boundary, path)
    boundary.call("GET", path + SCOPE, expected=403)
    boundary.call("GET", f"{path}?unit_id={B_SITE}", role="member", expected=403)
    with ThreadPoolExecutor(max_workers=2) as pool:
        revise = pool.submit(
            boundary.clients["member"].post,
            draft + "/versions" + SCOPE,
            json={**plan(), "expected_version": 1},
        )
        authorize = pool.submit(
            boundary.clients["admin"].post,
            draft + "/decision" + SCOPE,
            json=release_decision(1),
        )
        assert sorted([revise.result().status_code, authorize.result().status_code]) == [201, 409]
    assert [
        row["row_version"]
        for row in boundary.call("GET", draft + "/versions" + SCOPE, role="auditor")["items"]
    ] == [2, 1]
    with boundary.admin.connect() as db:
        read_grant = db.scalar(
            text("SELECT id FROM qms_access_grants WHERE user_id=:user AND capability=:cap"),
            {"user": USERS["auditor"], "cap": READ},
        )
    boundary.call("POST", f"/qms-access/grants/{read_grant}/revoke")
    assert not boundary.call("GET", BASE + SCOPE, role="auditor")["can_read_releases"]
    boundary.call("GET", path + SCOPE, role="auditor", expected=403)
    with boundary.runtime.begin() as db:
        context(db, user=USERS["member"], tenant=A)
        assert not db.scalar(
            text("SELECT has_table_privilege(current_user,:table,'UPDATE,DELETE,TRUNCATE')"),
            {"table": "qms_operational_release_versions"},
        )
        context(db, user=USERS["owner"], tenant=B)
        assert db.scalar(text("SELECT count(*) FROM qms_operational_release_versions")) == 0
