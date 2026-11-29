from __future__ import annotations

import os
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from test_module_operability_http_integrity import document, release
from test_tenant_suspension_integrity import SITE, USERS, A, B, Boundary, context
from test_tenant_suspension_integrity import boundary as boundary

pytestmark = [
    pytest.mark.tenant_suspension_integrity,
    pytest.mark.skipif(
        "PMC_TEST_RUNTIME_DATABASE_URL" not in os.environ,
        reason="requires disposable PostgreSQL",
    ),
]
TRAINING = f"/training/{A}"
FOLLOW_UP = f"{TRAINING}/follow-up"


def _employee(boundary: Boundary, name: str) -> str:
    return str(
        boundary.call(
            "POST",
            f"/employees/{A}",
            {"unit_id": str(SITE), "full_name": name, "job_title": "Inspector"},
            expected=201,
        )["id"]
    )


def _course(boundary: Boundary) -> str:
    return str(
        boundary.call(
            "POST",
            f"{TRAINING}/courses",
            {"code": "QA-ACK", "title": "Workshop"},
            expected=201,
        )["id"]
    )


def _assign(boundary: Boundary, employee: str, course: str, **fields: str) -> dict[str, Any]:
    result: dict[str, Any] = boundary.call(
        "POST",
        f"{TRAINING}/assignments",
        {"employee_id": employee, "course_id": course, **fields},
        expected=201,
    )
    return result


def test_documented_acknowledgment_keeps_receipt_visible_without_leaking_pdf(
    boundary: Boundary,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    course = _course(boundary)
    row = _assign(boundary, _employee(boundary, "Synthetic Learner"), course)
    base = f"{TRAINING}/assignments/{row['id']}/acknowledgment"
    today = row["assigned_on"]
    doc, draft, _ = document(boundary, monkeypatch)
    payload = {"acknowledged_on": today, "document_id": doc["id"], "revision_id": draft["id"]}
    assert [
        item["assignment_id"]
        for item in boundary.call(
            "GET",
            FOLLOW_UP + "?kind=acknowledgments",
        )["items"]
    ] == [row["id"]]
    assert boundary.call("GET", base, role="admin")["can_record"]
    assert not boundary.call("GET", base)["can_record"]
    assert (
        boundary.clients["admin"]
        .post(
            base,
            json=payload,
            headers={"X-CSRF-Token": ""},
        )
        .status_code
        == 403
    )
    boundary.call("POST", base, payload, role="admin", expected=409)
    assert boundary.call("GET", base, role="admin")["receipt"] is None
    revision = release(boundary, doc, draft)
    assert (
        boundary.call("GET", f"{base}/evidence", role="admin")["items"][0]["id"] == revision["id"]
    )

    second = _assign(boundary, _employee(boundary, "Synthetic Second"), course)
    with boundary.runtime.begin() as db:
        context(db, user=USERS["admin"], tenant=A)
        with (
            pytest.raises(DBAPIError, match="training_acknowledgment_requires_proof"),
            db.begin_nested(),
        ):
            db.execute(
                text("""
                INSERT INTO training_acknowledgments(id, tenant_id, assignment_id, unit_id,
                    acknowledged_on) VALUES (:id, :tenant, :assignment, :unit, :when)
                """),
                {
                    "id": uuid4(),
                    "tenant": A,
                    "assignment": UUID(second["id"]),
                    "unit": SITE,
                    "when": datetime.now(UTC).date(),
                },
            )
            db.execute(text("SET CONSTRAINTS training_acknowledgment_requires_proof IMMEDIATE"))
    receipt = boundary.call("POST", base, payload, role="admin", expected=201)
    assert receipt["acknowledged_on"] == today and receipt["recorded_by_name"] == "Synthetic admin"
    assert receipt["evidence"]["file_sha256"] == revision["file_sha256"]
    boundary.call("POST", base, payload, role="admin", expected=409)
    visible = boundary.call("GET", base)
    assert not visible["can_record"] and visible["receipt"]["id"] == receipt["id"]
    assert visible["receipt"]["evidence"] is None
    assert [
        item["assignment_id"]
        for item in boundary.call(
            "GET",
            FOLLOW_UP + "?kind=acknowledgments",
        )["items"]
    ] == [second["id"]]
    with boundary.admin.connect() as db:
        event = db.execute(
            text("""
            SELECT action, actor_user_id, new_values FROM audit_events WHERE resource_id=:id
        """),
            {"id": UUID(receipt["id"])},
        ).one()
    assert (
        event.action == "training_acknowledgment.recorded" and event.actor_user_id == USERS["admin"]
    )
    assert set(event.new_values) == {"acknowledged_on", "assignment_id"}
    with pytest.raises(DBAPIError, match="cannot discard training acknowledgments"):
        command.downgrade(Config("alembic.ini"), "0068_training_assessments")
    assert boundary.call("GET", base, role="admin")["receipt"] == receipt
    boundary.call("GET", base, role="member", expected=403)
    boundary.call("POST", "/auth/tenant", {"tenant_id": str(B)})
    boundary.call("GET", base, expected=409)
    boundary.call("GET", base.replace(TRAINING, f"/training/{B}"), expected=404)


def test_training_follow_up_orders_deadlines_and_uses_latest_competence_across_retakes(
    boundary: Boundary,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = datetime.now(UTC)
    today = now.date()
    course = _course(boundary)
    first = _employee(boundary, "Synthetic Learner")
    old_id = uuid4()
    with boundary.admin.begin() as db:
        db.execute(
            text("""
            INSERT INTO training_assignments(id, tenant_id, employee_id, course_id, status,
                due_on, row_version, created_at, updated_at)
            VALUES (:id, :tenant, :employee, :course, 'assigned', :due, 1, :past, :past)
        """),
            {
                "id": old_id,
                "tenant": A,
                "employee": UUID(first),
                "course": UUID(course),
                "due": today - timedelta(days=2),
                "past": now - timedelta(days=10),
            },
        )
    today_row = _assign(
        boundary,
        _employee(boundary, "Synthetic Today"),
        course,
        due_on=today.isoformat(),
    )
    upcoming = _assign(
        boundary,
        _employee(boundary, "Synthetic Future"),
        course,
        due_on=(today + timedelta(days=8)).isoformat(),
    )
    result = boundary.call("GET", FOLLOW_UP + "?window_days=7")
    assert [(item["id"], item["status"]) for item in result["items"]] == [
        (str(old_id), "overdue"),
        (today_row["id"], "due_today"),
    ]
    assert boundary.call("GET", FOLLOW_UP)["items"][2]["id"] == upcoming["id"]
    assert boundary.call("GET", FOLLOW_UP + "?limit=1")["has_more"]
    boundary.call("GET", FOLLOW_UP, role="member", expected=403)

    doc, draft, _ = document(boundary, monkeypatch)
    evidence = release(boundary, doc, draft)
    data = {
        "expected_version": 0,
        "assessed_on": today.isoformat(),
        "valid_until": today.isoformat(),
        "outcome": "competent",
        "method": "practical",
        "findings": "Synthetic finding",
        "document_id": doc["id"],
        "revision_id": evidence["id"],
    }
    assignment = f"{TRAINING}/assignments/{old_id}"
    completion = {"expected_version": 1, "completed_on": today.isoformat()}
    boundary.call("POST", f"{assignment}/complete", completion)
    boundary.call("POST", f"{assignment}/assessments", data, role="admin", expected=201)
    path = FOLLOW_UP + "?kind=competence"
    assert boundary.call("GET", path)["items"] == []
    item = boundary.call("GET", path, role="admin")["items"][0]
    assert item["assignment_id"] == str(old_id) and item["status"] == "due_today"
    retake = _assign(boundary, first, course)
    retake_path = f"{TRAINING}/assignments/{retake['id']}"
    boundary.call("POST", f"{retake_path}/complete", completion)
    boundary.call(
        "POST",
        f"{retake_path}/assessments",
        {
            **data,
            "outcome": "not_yet_competent",
            "valid_until": None,
        },
        role="admin",
        expected=201,
    )
    assert boundary.call("GET", path, role="admin")["items"] == []
