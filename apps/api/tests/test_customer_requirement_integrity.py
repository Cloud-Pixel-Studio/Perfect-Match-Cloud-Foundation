from __future__ import annotations

import os
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import uuid4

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
        "PMC_TEST_RUNTIME_DATABASE_URL" not in os.environ, reason="requires disposable PostgreSQL"
    ),
]
BASE = "/customer-requirements"
SCOPE = f"?unit_id={SITE}"
READ = "customer_requirements.read"
MANAGE = "customer_requirements.manage"
REVIEW = "customer_requirements.review"


def offering(*, verbal: bool = False) -> dict[str, Any]:
    return {
        "title": "Request for incoming inspection",
        "customer_name": "Synthetic Components",
        "offering": "Inspection service",
        "source_type": "verbal" if verbal else "written",
        "source_reference": None if verbal else "RFQ-14 revision B",
        "requirements": {
            "customer": "Inspect 500 pieces including the return shipment",
            "intended_use": "The accepted report will support receiving release",
            "organization": "Retain a signed inspection worksheet",
            "regulatory": "Review concluded there is no additional local requirement",
            "differences": "The customer confirmed the delivery slot in the revised offer",
        },
        "feasibility": "Verified inspector availability and instrument calibration",
    }


def communication(version: int, kind: str = "requirements_confirmation") -> dict[str, Any]:
    return {
        "id": str(uuid4()),
        "version": version,
        "kind": kind,
        "occurred_on": datetime.now(UTC).date().isoformat(),
        "channel": "Email",
        "counterpart": "Synthetic purchasing coordinator",
        "reference": "Synthetic correspondence record 89",
        "summary": "The customer confirmed the documented quantity and delivery window.",
    }


def decision(version: int, value: str = "approved") -> dict[str, Any]:
    return {"expected_version": version, "decision": value, "review_note": "Independent decision."}


def test_review_requires_exact_customer_confirmation_and_keeps_the_prior_approval(
    boundary: Boundary,
) -> None:
    grant(boundary, "member", READ, MANAGE, REVIEW)
    grant(boundary, "admin", READ, REVIEW)
    grant(boundary, "auditor", READ)
    identifier = uuid4()
    path = f"{BASE}/{identifier}"
    recorded = offering(verbal=True)
    boundary.call(
        "POST",
        BASE + SCOPE,
        {"requirement_id": str(identifier), **recorded},
        role="member",
        expected=201,
    )
    boundary.call("POST", path + "/decision" + SCOPE, decision(1), role="admin", expected=409)
    log = communication(1)
    first = boundary.call(
        "POST", path + "/communications" + SCOPE, log, role="member", expected=201
    )
    assert (
        boundary.call("POST", path + "/communications" + SCOPE, log, role="member", expected=201)
        == first
    )
    boundary.call(
        "POST",
        path + "/communications" + SCOPE,
        {**log, "summary": "Different"},
        role="member",
        expected=409,
    )
    boundary.call("POST", path + "/decision" + SCOPE, decision(1), role="member", expected=409)
    assert not boundary.call("GET", BASE + SCOPE, role="auditor")["items"][0]["can_decide"]
    returned = boundary.call(
        "POST",
        path + "/decision" + SCOPE,
        decision(1, "changes_requested"),
        role="admin",
        expected=201,
    )
    assert returned["status"] == "changes_requested"
    new_draft = {**recorded, "expected_version": 2, "offering": "Revised inspection service"}
    boundary.call("POST", path + "/versions" + SCOPE, new_draft, role="member", expected=201)
    boundary.call("POST", path + "/decision" + SCOPE, decision(3), role="admin", expected=409)
    boundary.call(
        "POST", path + "/communications" + SCOPE, communication(3), role="member", expected=201
    )
    assert boundary.call("GET", BASE + SCOPE, role="admin")["items"][0]["approval_ready"]
    response = boundary.clients["admin"].post(
        path + "/decision" + SCOPE,
        json=decision(3),
        headers={"X-CSRF-Token": ""},
    )
    assert response.status_code == 403
    approved = boundary.call(
        "POST",
        path + "/decision" + SCOPE,
        decision(3),
        role="admin",
        expected=201,
    )
    assert (approved["row_version"], approved["actor_name"]) == (4, "Synthetic admin")
    amendment = {
        **offering(),
        "expected_version": 4,
        "change_reason": "The customer requested new packaging.",
        "document_updates": "Revised work instructions WI-10 rev. C",
    }
    boundary.call("POST", path + "/versions" + SCOPE, amendment, role="member", expected=201)
    item = boundary.call("GET", BASE + SCOPE, role="auditor")["items"][0]
    assert (item["approved_version"], item["row_version"], item["cycle"]) == (4, 5, 2)
    boundary.call(
        "POST",
        path + "/communications" + SCOPE,
        communication(5, "changes_distributed"),
        role="member",
        expected=409,
    )
    boundary.call("POST", path + "/decision" + SCOPE, decision(5), role="admin", expected=201)
    assert not boundary.call("GET", BASE + SCOPE, role="auditor")["items"][0][
        "distribution_recorded"
    ]
    distribution = communication(6, "changes_distributed")
    boundary.call(
        "POST", path + "/communications" + SCOPE, distribution, role="member", expected=201
    )
    item = boundary.call("GET", BASE + SCOPE, role="auditor")["items"][0]
    assert item["approved_version"] == 6 and item["distribution_recorded"]
    history = boundary.call("GET", path + "/versions" + SCOPE, role="auditor")["items"]
    assert [row["row_version"] for row in history] == [6, 5, 4, 3, 2, 1]
    assert history[2]["offering"] == "Revised inspection service"
    with boundary.admin.connect() as db:
        events = db.execute(
            text("""
            SELECT action, new_values FROM audit_events WHERE resource_id=:id ORDER BY occurred_at
        """),
            {"id": identifier},
        ).all()
    assert len(events) == 9
    assert all(set(row.new_values) == {"unit_id", "row_version"} for row in events)
    with pytest.raises(DBAPIError, match="cannot discard customer requirement history"):
        command.downgrade(Config("alembic.ini"), "0071_management_reviews")


def test_customer_requirements_have_separate_scoped_authority_and_immutable_history(
    boundary: Boundary,
) -> None:
    grant(boundary, "member", READ, MANAGE)
    grant(boundary, "admin", "context.read", "context.manage", "context.review")
    identifier = uuid4()
    path = f"{BASE}/{identifier}"
    boundary.call(
        "POST",
        BASE + SCOPE,
        {"requirement_id": str(identifier), **offering()},
        role="member",
        expected=201,
    )
    boundary.call("GET", BASE + SCOPE, role="admin", expected=403)
    boundary.call("GET", f"{BASE}?unit_id={B_SITE}", role="member", expected=403)
    future = {
        **communication(1),
        "occurred_on": (datetime.now(UTC).date() + timedelta(days=1)).isoformat(),
    }
    boundary.call("POST", path + "/communications" + SCOPE, future, role="member", expected=422)
    boundary.call(
        "POST", path + "/communications" + SCOPE, communication(2), role="member", expected=409
    )
    with boundary.runtime.begin() as db:
        context(db, user=USERS["member"], tenant=A)
        for table in (
            "qms_customer_requirement_versions",
            "qms_customer_requirement_communications",
        ):
            assert not db.scalar(
                text("SELECT has_table_privilege(current_user,:table,'UPDATE,DELETE,TRUNCATE')"),
                {"table": table},
            )
        context(db, user=USERS["owner"], tenant=B)
        assert db.scalar(text("SELECT count(*) FROM qms_customer_requirement_versions")) == 0


def test_concurrent_revision_and_approval_create_one_version(boundary: Boundary) -> None:
    grant(boundary, "member", READ, MANAGE)
    grant(boundary, "admin", READ, REVIEW)
    identifier = uuid4()
    path = f"{BASE}/{identifier}"
    boundary.call(
        "POST",
        BASE + SCOPE,
        {"requirement_id": str(identifier), **offering()},
        role="member",
        expected=201,
    )
    with ThreadPoolExecutor(max_workers=2) as pool:
        revise = pool.submit(
            boundary.clients["member"].post,
            path + "/versions" + SCOPE,
            json={**offering(), "expected_version": 1, "offering": "Revised offering"},
        )
        approve = pool.submit(
            boundary.clients["admin"].post,
            path + "/decision" + SCOPE,
            json=decision(1),
        )
        assert sorted([revise.result().status_code, approve.result().status_code]) == [201, 409]
    history = boundary.call("GET", path + "/versions" + SCOPE, role="admin")["items"]
    assert [item["row_version"] for item in history] == [2, 1]
