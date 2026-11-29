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
BASE = "/management-reviews"


def complete_minutes() -> dict[str, Any]:
    today = datetime.now(UTC).date()
    return {
        "title": "Quarterly quality review",
        "meeting_on": today.isoformat(),
        "next_review_on": (today + timedelta(days=90)).isoformat(),
        "attendees": "Operations and quality directors",
        "conclusion": "The system remains suitable, adequate, effective and aligned.",
        "inputs": {
            "previous_actions": "Verified the deadlines set last quarter",
            "context_changes": "The second shift is operational",
            "interested_parties": "Updated customer receiving hours",
            "corrective_actions": "Recurring packaging errors declined",
            "measurements": "Weekly inspection times remained stable",
            "audit_results": "One follow-up at the receiving dock",
            "customer_feedback": "No unresolved claims within the period",
            "quality_objectives": "The quarter met its inspection target",
            "process_and_conformity": "The quarterly conformity rate improved",
            "external_providers": "The provider met its delivery target",
            "improvement_opportunities": "Pilot the revised checklist",
            "resource_adequacy": "Current tools support the scheduled workload",
            "risk_action_effectiveness": "The revised inspection catches the known error",
            "opportunity_action_effectiveness": "The pilot reduced manual entry time",
        },
        "results": {
            "improvements": "Quality lead to pilot the checklist by the next review",
            "system_changes": "Operations to revise the receiving process",
            "resource_needs": "Approve one additional inspection workstation",
        },
    }


def test_minutes_keep_the_complete_draft_and_independent_approval(boundary: Boundary) -> None:
    grant(boundary, "member", "context.read", "context.manage", "context.review")
    grant(boundary, "admin", "context.read", "context.review")
    grant(boundary, "auditor", "context.read")
    review_id = uuid4()
    unit = f"?unit_id={SITE}"
    root = f"{BASE}/{review_id}"
    complete = complete_minutes()
    draft = {
        "review_id": str(review_id),
        "title": "Planning draft",
        "meeting_on": complete["meeting_on"],
    }
    assert (
        boundary.call("POST", BASE + unit, draft, role="member", expected=201)["row_version"] == 1
    )
    boundary.call("POST", BASE + unit, draft, role="member", expected=409)
    boundary.call(
        "POST", root + "/approve" + unit, {"expected_version": 1}, role="admin", expected=422
    )
    unknown = {**complete, "inputs": {**complete["inputs"], "unsupported_topic": "Rejected"}}
    boundary.call(
        "POST",
        root + "/versions" + unit,
        {"expected_version": 1, **unknown},
        role="member",
        expected=422,
    )
    boundary.call(
        "POST",
        root + "/versions" + unit,
        {"expected_version": 1, **complete},
        role="member",
        expected=201,
    )
    boundary.call(
        "POST",
        root + "/versions" + unit,
        {"expected_version": 1, **complete},
        role="member",
        expected=409,
    )
    assert not boundary.call("GET", BASE + unit, role="member")["items"][0]["can_approve"]
    boundary.call(
        "POST", root + "/approve" + unit, {"expected_version": 2}, role="member", expected=409
    )
    boundary.call(
        "POST", root + "/approve" + unit, {"expected_version": 2}, role="auditor", expected=403
    )
    assert boundary.call("GET", BASE + unit, role="admin")["items"][0]["can_approve"]
    response = boundary.clients["admin"].post(
        root + "/approve" + unit, json={"expected_version": 2}, headers={"X-CSRF-Token": ""}
    )
    assert response.status_code == 403
    approved = boundary.call(
        "POST", root + "/approve" + unit, {"expected_version": 2}, role="admin", expected=201
    )
    assert (approved["status"], approved["row_version"], approved["actor_name"]) == (
        "approved",
        3,
        "Synthetic admin",
    )
    assert all(approved[key] == value for key, value in complete.items())
    boundary.call(
        "POST",
        root + "/versions" + unit,
        {"expected_version": 3, **complete},
        role="member",
        expected=409,
    )
    history = boundary.call("GET", root + "/versions" + unit, role="auditor")
    assert not history["can_manage"]
    assert [(item["title"], item["actor_name"]) for item in history["items"]] == [
        ("Quarterly quality review", "Synthetic admin"),
        ("Quarterly quality review", "Synthetic member"),
        ("Planning draft", "Synthetic member"),
    ]
    with boundary.admin.connect() as db:
        rows = db.execute(
            text("""
            SELECT action, actor_user_id, new_values FROM audit_events
            WHERE resource_id=:id ORDER BY occurred_at
        """),
            {"id": review_id},
        ).all()
    assert [row.action for row in rows] == [
        "management_review.created",
        "management_review.revised",
        "management_review.approved",
    ]
    assert rows[-1].actor_user_id == USERS["admin"]
    assert rows[-1].new_values == {"unit_id": str(SITE), "row_version": 3}
    with pytest.raises(DBAPIError, match="cannot discard management review history"):
        command.downgrade(Config("alembic.ini"), "0070_quality_objectives")
    assert boundary.call("GET", BASE + unit, role="auditor")["items"][0]["status"] == "approved"


def test_review_is_bound_to_its_company_unit_and_original_content(boundary: Boundary) -> None:
    grant(boundary, "member", "context.read", "context.manage")
    grant(boundary, "admin", "context.read", "context.review")
    review_id = uuid4()
    complete = complete_minutes()
    boundary.call(
        "POST",
        f"{BASE}?unit_id={SITE}",
        {"review_id": str(review_id), **complete},
        role="member",
        expected=201,
    )
    boundary.call("GET", f"{BASE}?unit_id={B_SITE}", role="admin", expected=403)
    boundary.call("GET", f"{BASE}/{uuid4()}/versions?unit_id={SITE}", role="admin", expected=404)
    with boundary.runtime.begin() as db:
        context(db, user=USERS["admin"], tenant=A)
        with pytest.raises(DBAPIError, match="requires complete minutes"), db.begin_nested():
            db.execute(
                text("""
                INSERT INTO qms_management_review_versions
                    (tenant_id, unit_id, review_id, row_version, status, title, meeting_on,
                     next_review_on, attendees, conclusion, inputs, results, actor_user_id)
                SELECT tenant_id, unit_id, review_id, 2, 'approved', 'Changed title', meeting_on,
                       next_review_on, attendees, conclusion, inputs, results, :actor
                FROM qms_management_review_versions WHERE review_id=:review
            """),
                {"actor": USERS["admin"], "review": review_id},
            )
        assert not db.scalar(
            text(
                "SELECT has_table_privilege("
                "current_user,'qms_management_review_versions','UPDATE,DELETE,TRUNCATE')"
            )
        )
        context(db, user=USERS["owner"], tenant=B)
        assert db.scalar(text("SELECT count(*) FROM qms_management_review_versions")) == 0


def test_concurrent_revision_and_approval_create_only_one_successor(boundary: Boundary) -> None:
    grant(boundary, "member", "context.read", "context.manage")
    grant(boundary, "admin", "context.read", "context.review")
    review_id = uuid4()
    minutes = complete_minutes()
    boundary.call(
        "POST",
        f"{BASE}?unit_id={SITE}",
        {"review_id": str(review_id), **minutes},
        role="member",
        expected=201,
    )
    with ThreadPoolExecutor(max_workers=2) as pool:
        revise = pool.submit(
            boundary.clients["member"].post,
            f"{BASE}/{review_id}/versions?unit_id={SITE}",
            json={**minutes, "title": "Revised", "expected_version": 1},
        )
        approve = pool.submit(
            boundary.clients["admin"].post,
            f"{BASE}/{review_id}/approve?unit_id={SITE}",
            json={"expected_version": 1},
        )
        assert sorted([revise.result().status_code, approve.result().status_code]) == [201, 409]
    history = boundary.call("GET", f"{BASE}/{review_id}/versions?unit_id={SITE}", role="admin")
    assert [row["row_version"] for row in history["items"]] == [2, 1]
