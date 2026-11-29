from __future__ import annotations

import os
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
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
SESSIONS = f"{TRAINING}/sessions"


def _course(boundary: Boundary, code: str) -> dict[str, Any]:
    result: dict[str, Any] = boundary.call(
        "POST",
        f"{TRAINING}/courses",
        {"code": code, "title": f"Synthetic training {code}"},
        expected=201,
    )
    return result


def _assign(boundary: Boundary, course_id: str, name: str) -> str:
    employee = boundary.call(
        "POST",
        f"/employees/{A}",
        {"full_name": name, "job_title": "Inspector", "unit_id": str(SITE)},
        expected=201,
    )
    assignment = boundary.call(
        "POST",
        f"{TRAINING}/assignments",
        {"employee_id": employee["id"], "course_id": course_id},
        expected=201,
    )
    return str(assignment["id"])


def _schedule(course_id: str, *, future: bool = False) -> dict[str, str]:
    start = datetime.now(UTC) + timedelta(hours=3 if future else -3)
    return {
        "course_id": course_id,
        "starts_at": start.isoformat(),
        "ends_at": (start + timedelta(hours=1)).isoformat(),
        "location": "Synthetic room",
    }


def test_training_session_preserves_attendance_without_completing_an_assignment(
    boundary: Boundary,
) -> None:
    course = _course(boundary, "QA-05")
    other = _course(boundary, "QA-06")
    assignment = _assign(boundary, course["id"], "Synthetic Learner A")
    second = _assign(boundary, course["id"], "Synthetic Learner B")
    unrelated = _assign(boundary, other["id"], "Synthetic Other")
    times = _schedule(course["id"])
    boundary.call("POST", SESSIONS, {**times, "ends_at": times["starts_at"]}, expected=422)
    row = boundary.call("POST", SESSIONS, times, expected=201)
    session = f"{SESSIONS}/{row['id']}"
    roster = f"{session}/attendance"
    assert (
        boundary.call("GET", f"{session}/candidates?search=Learner A")["items"][0]["id"]
        == assignment
    )
    boundary.call("POST", roster, {"assignment_id": unrelated}, expected=409)
    first = boundary.call("POST", roster, {"assignment_id": assignment}, role="admin", expected=201)
    next_ = boundary.call("POST", roster, {"assignment_id": second}, expected=201)
    assert first["status"] == "pending"
    assert boundary.call("GET", f"{session}/candidates")["items"] == []
    boundary.call("POST", roster, {"assignment_id": assignment}, expected=409)
    update = {name: value for name, value in times.items() if name != "course_id"}
    scheduled = boundary.call(
        "PATCH", session, {**update, "location": "Room 2", "expected_version": 1}
    )
    assert scheduled["row_version"] == 2 and scheduled["location"] == "Room 2"
    boundary.call("POST", f"{session}/close", {"expected_version": 2}, expected=409)

    first_url, next_url = f"{roster}/{first['id']}", f"{roster}/{next_['id']}"
    present = boundary.call(
        "PATCH", first_url, {"status": "present", "expected_version": 1}, role="admin"
    )
    assert present["row_version"] == 2
    boundary.call("PATCH", first_url, {"status": "absent", "expected_version": 1}, expected=409)
    boundary.call(
        "PATCH", session, {**update, "location": "Room 3", "expected_version": 2}, expected=409
    )
    boundary.call("POST", f"{session}/cancel", {"expected_version": 2}, expected=409)
    boundary.call("PATCH", next_url, {"status": "absent", "expected_version": 1})
    boundary.call("PATCH", next_url, {"status": "excused", "expected_version": 2})
    closed = boundary.call("POST", f"{session}/close", {"expected_version": 2})
    assert closed["status"] == "closed"
    boundary.call("PATCH", next_url, {"status": "present", "expected_version": 3}, expected=409)
    saved = boundary.call("GET", roster)
    assert (saved["total"], saved["pending_count"]) == (2, 0)
    assert [item["status"] for item in saved["items"]] == ["present", "excused"]
    assert len(boundary.call("GET", f"{TRAINING}/assignments?status=assigned")["items"]) == 3
    with boundary.admin.connect() as db:
        events = db.execute(
            text("""
                SELECT action, actor_user_id, new_values FROM audit_events
                WHERE resource_id=:id ORDER BY occurred_at
            """),
            {"id": UUID(first["id"])},
        ).all()
    assert [event.action for event in events] == [
        "training_attendance.enrolled",
        "training_attendance.recorded",
    ]
    assert all(event.actor_user_id == USERS["admin"] for event in events)
    assert (
        events[1].new_values["status"] == "present" and "employee_name" not in events[1].new_values
    )
    with pytest.raises(DBAPIError, match="cannot discard training sessions and attendance"):
        command.downgrade(Config("alembic.ini"), "0066_employee_training")
    assert boundary.call("GET", roster) == saved


def test_session_cancellation_preserves_roster_and_is_scope_bound(boundary: Boundary) -> None:
    course = _course(boundary, "QA-07")
    assignment = _assign(boundary, course["id"], "Synthetic Learner")
    row = boundary.call("POST", SESSIONS, _schedule(course["id"], future=True), expected=201)
    session = f"{SESSIONS}/{row['id']}"
    roster = f"{session}/attendance"
    owner = boundary.clients["owner"]
    assert (
        owner.post(
            roster, json={"assignment_id": assignment}, headers={"X-CSRF-Token": ""}
        ).status_code
        == 403
    )
    attendance = boundary.call("POST", roster, {"assignment_id": assignment}, expected=201)
    boundary.call("GET", roster, role="member", expected=403)
    boundary.call("GET", SESSIONS, role="auditor", expected=403)
    entry = f"{roster}/{attendance['id']}"
    boundary.call("PATCH", entry, {"status": "present", "expected_version": 1}, expected=409)
    boundary.call("POST", f"{session}/close", {"expected_version": 1}, expected=409)
    cancelled = boundary.call("POST", f"{session}/cancel", {"expected_version": 1})
    assert cancelled["status"] == "cancelled"
    assert boundary.call("GET", roster)["items"] == [attendance]
    boundary.call("POST", roster, {"assignment_id": assignment}, expected=409)
    boundary.call("POST", "/auth/tenant", {"tenant_id": str(B)})
    boundary.call("GET", roster, expected=409)
    path_b = f"/training/{B}/sessions"
    assert boundary.call("GET", path_b)["items"] == []
    boundary.call("GET", f"{path_b}/{row['id']}/attendance", expected=404)
    boundary.call("POST", path_b, _schedule(course["id"]), expected=409)
    with boundary.runtime.begin() as db:
        context(db, user=USERS["owner"], tenant=B)
        assert db.scalar(text("SELECT count(*) FROM training_sessions")) == 0
        assert db.scalar(text("SELECT count(*) FROM training_attendance")) == 0
