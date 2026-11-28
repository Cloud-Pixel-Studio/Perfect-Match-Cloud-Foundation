from __future__ import annotations

import os
from datetime import UTC, datetime, timedelta
from uuid import UUID

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from test_tenant_suspension_integrity import B_SITE, SITE, USERS, A, B, Boundary, context
from test_tenant_suspension_integrity import boundary as boundary

pytestmark = [
    pytest.mark.tenant_suspension_integrity,
    pytest.mark.skipif(
        "PMC_TEST_RUNTIME_DATABASE_URL" not in os.environ,
        reason="requires disposable PostgreSQL",
    ),
]
BASE = f"/training/{A}"
COURSE = {"code": "QA-01", "title": "Synthetic inspector induction", "description": "Synthetic"}


def test_training_course_assignment_completion_and_audit(boundary: Boundary) -> None:
    today = datetime.now(UTC).date()
    course = boundary.call("POST", f"{BASE}/courses", COURSE, expected=201)
    url = f"{BASE}/courses/{course['id']}"
    assert boundary.call("GET", f"{BASE}/courses?search=qa-01", role="admin")["items"] == [course]
    boundary.call("POST", f"{BASE}/courses", COURSE, expected=409)
    employee = boundary.call(
        "POST",
        f"/employees/{A}",
        {
            "unit_id": str(SITE),
            "full_name": "Synthetic Employee",
            "job_title": "Inspector",
        },
        expected=201,
    )
    assignment_data = {
        "course_id": course["id"],
        "employee_id": employee["id"],
        "due_on": (today + timedelta(days=14)).isoformat(),
    }
    assignment = boundary.call(
        "POST", f"{BASE}/assignments", assignment_data, role="admin", expected=201
    )
    assign_url = f"{BASE}/assignments/{assignment['id']}"
    assert assignment["course_title"] == course["title"] and assignment["status"] == "assigned"
    boundary.call("POST", f"{BASE}/assignments", assignment_data, expected=409)
    edited = boundary.call(
        "PATCH", url, {"title": "Updated inspector induction", "expected_version": 1}
    )
    assert edited["row_version"] == 2
    boundary.call("PATCH", url, {"title": "Stale", "expected_version": 1}, expected=409)
    boundary.call("POST", f"{url}/archive", {"expected_version": 2})
    assert boundary.call("GET", f"{BASE}/courses")["items"] == []
    assert (
        boundary.call("GET", f"{BASE}/courses?include_archived=true")["items"][0]["status"]
        == "archived"
    )
    boundary.call(
        "POST",
        f"{assign_url}/complete",
        {
            "expected_version": 1,
            "completed_on": (today + timedelta(days=1)).isoformat(),
        },
        expected=422,
    )
    completed = boundary.call(
        "POST",
        f"{assign_url}/complete",
        {
            "expected_version": 1,
            "completed_on": today.isoformat(),
        },
        role="admin",
    )
    assert completed["course_title"] == course["title"] and completed["status"] == "completed"
    boundary.call("POST", f"{assign_url}/cancel", {"expected_version": 2}, expected=409)
    boundary.call("POST", f"{BASE}/assignments", assignment_data, expected=409)
    boundary.call("POST", f"{url}/restore", {"expected_version": 3})
    retake = boundary.call("POST", f"{BASE}/assignments", assignment_data, expected=201)
    assert retake["course_title"] == edited["title"] and retake["id"] != assignment["id"]
    cancelled = boundary.call(
        "POST", f"{BASE}/assignments/{retake['id']}/cancel", {"expected_version": 1}
    )
    assert cancelled["status"] == "cancelled" and cancelled["completed_on"] is None
    assert boundary.call(
        "GET", f"{BASE}/assignments?employee_id={employee['id']}&status=completed"
    )["items"] == [completed]

    with boundary.admin.connect() as db:
        events = db.execute(
            text("""
            SELECT action, actor_user_id, old_values, new_values FROM audit_events
            WHERE resource_id = :id ORDER BY occurred_at
        """),
            {"id": UUID(assignment["id"])},
        ).all()
    assert [event.action for event in events] == [
        "training_assignment.created",
        "training_assignment.completed",
    ]
    assert all(event.actor_user_id == USERS["admin"] for event in events)
    assert events[1].old_values["status"] == "assigned"
    assert events[1].new_values["status"] == "completed"
    assert "Synthetic Employee" not in repr(events) and course["title"] not in repr(events)
    with pytest.raises(DBAPIError, match="cannot discard training records"):
        command.downgrade(Config("alembic.ini"), "0065_employee_portraits")
    assert boundary.call("GET", f"{BASE}/assignments?status=completed")["items"] == [completed]


def test_training_scope_no_cross_company_assignment_and_archived_employee_is_ineligible(
    boundary: Boundary,
) -> None:
    course = boundary.call("POST", f"{BASE}/courses", COURSE, expected=201)
    employee_data = {
        "unit_id": str(SITE),
        "full_name": "Synthetic Employee",
        "job_title": "Inspector",
    }
    first = boundary.call("POST", f"/employees/{A}", employee_data, expected=201)
    for role in ("auditor", "member"):
        boundary.call("GET", f"{BASE}/courses", role=role, expected=403)
        boundary.call("POST", f"{BASE}/courses", COURSE, role=role, expected=403)
        boundary.call("GET", f"{BASE}/assignments", role=role, expected=403)
    owner = boundary.clients["owner"]
    assert owner.get(f"{BASE}/courses").headers["cache-control"] == "private, no-store"
    assert (
        owner.post(f"{BASE}/courses", json=COURSE, headers={"X-CSRF-Token": ""}).status_code == 403
    )
    boundary.call("POST", f"/employees/{A}/{first['id']}/archive", {"expected_version": 1})
    boundary.call(
        "POST",
        f"{BASE}/assignments",
        {"course_id": course["id"], "employee_id": first["id"]},
        expected=404,
    )
    boundary.call("POST", "/auth/tenant", {"tenant_id": str(B)})
    path_b = f"/training/{B}"
    boundary.call("GET", f"{BASE}/courses", expected=409)
    assert boundary.call("GET", f"{path_b}/courses")["items"] == []
    second = boundary.call(
        "POST",
        f"/employees/{B}",
        {**employee_data, "unit_id": str(B_SITE)},
        expected=201,
    )
    boundary.call(
        "POST",
        f"{path_b}/assignments",
        {
            "course_id": course["id"],
            "employee_id": second["id"],
        },
        expected=409,
    )
    course_b = boundary.call("POST", f"{path_b}/courses", COURSE, expected=201)
    boundary.call(
        "POST",
        f"{path_b}/assignments",
        {
            "course_id": course_b["id"],
            "employee_id": first["id"],
        },
        expected=404,
    )
    assert boundary.call("GET", f"{path_b}/assignments")["items"] == []
    with boundary.runtime.begin() as db:
        context(db, user=USERS["member"], tenant=A)
        assert db.scalar(text("SELECT count(*) FROM training_courses")) == 0
        assert db.scalar(text("SELECT count(*) FROM training_assignments")) == 0
    with boundary.runtime.begin() as db:
        context(db, user=USERS["owner"], tenant=B)
        assert db.scalars(text("SELECT id FROM training_courses")).all() == [UUID(course_b["id"])]
