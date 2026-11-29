from __future__ import annotations

import hashlib
import os
from datetime import UTC, datetime, timedelta
from uuid import UUID

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from test_module_operability_http_integrity import PDF, document, release
from test_tenant_suspension_integrity import SITE, USERS, A, B, Boundary, context
from test_tenant_suspension_integrity import boundary as boundary

pytestmark = [
    pytest.mark.tenant_suspension_integrity,
    pytest.mark.skipif(
        "PMC_TEST_RUNTIME_DATABASE_URL" not in os.environ,
        reason="requires disposable PostgreSQL",
    ),
]


def _assignment(boundary: Boundary) -> str:
    employee = boundary.call(
        "POST",
        f"/employees/{A}",
        {"unit_id": str(SITE), "full_name": "Synthetic Learner", "job_title": "Inspector"},
        expected=201,
    )
    course = boundary.call(
        "POST",
        f"/training/{A}/courses",
        {"code": "QA-ASSESS", "title": "Inspection practice"},
        expected=201,
    )
    row = boundary.call(
        "POST",
        f"/training/{A}/assignments",
        {"course_id": course["id"], "employee_id": employee["id"]},
        expected=201,
    )
    return f"/training/{A}/assignments/{row['id']}"


def _complete(boundary: Boundary, assignment: str) -> str:
    today = datetime.now(UTC).date().isoformat()
    boundary.call("POST", assignment + "/complete", {"expected_version": 1, "completed_on": today})
    return today


def test_training_assessment_preserves_attributed_result_and_exact_pdf_revision(
    boundary: Boundary,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assignment = _assignment(boundary)
    url = assignment + "/assessments"
    doc, draft, _ = document(boundary, monkeypatch)
    today = datetime.now(UTC).date()
    data = {
        "expected_version": 0,
        "assessed_on": today.isoformat(),
        "valid_until": (today + timedelta(days=365)).isoformat(),
        "method": "practical",
        "findings": "Synthetic observation of inspection limits",
        "outcome": "competent",
        "document_id": doc["id"],
        "revision_id": draft["id"],
    }
    boundary.call("POST", url, data, role="admin", expected=409)
    _complete(boundary, assignment)
    assert boundary.call("GET", f"{url}/evidence", role="admin")["items"] == []
    boundary.call("POST", url, data, role="admin", expected=409)
    first = release(boundary, doc, draft)
    options = boundary.call("GET", f"{url}/evidence?search=HTTP-DOC", role="admin")["items"]
    assert [option["id"] for option in options] == [first["id"]]
    boundary.call(
        "POST",
        url,
        {
            **data,
            "assessed_on": (today + timedelta(days=1)).isoformat(),
        },
        role="admin",
        expected=422,
    )
    boundary.call(
        "POST",
        url,
        {
            **data,
            "outcome": "not_yet_competent",
        },
        role="admin",
        expected=422,
    )
    result = boundary.call("POST", url, data, role="admin", expected=201)
    assert result["row_version"] == 1
    assert result["revision_id"] == first["id"] and result["document_revision"] == "1"
    assert result["file_sha256"] == hashlib.sha256(PDF).hexdigest()
    assert result["assessor_name"] == "Synthetic admin"
    boundary.call("POST", url, data, role="admin", expected=409)
    doc_path = f"/documents/{doc['id']}/revisions"
    newer = boundary.call(
        "POST",
        doc_path,
        {
            "revision": "2",
            "change_summary": "New synthetic evidence",
        },
        role="member",
        expected=201,
    )
    replacement = PDF + b"\n% revised"
    response = boundary.clients["member"].put(
        f"{doc_path}/{newer['id']}/file",
        content=replacement,
        headers={"Content-Type": "application/pdf"},
    )
    assert response.status_code == 202
    newer = next(r for r in boundary.call("GET", doc_path, role="member") if r["id"] == newer["id"])
    second = release(boundary, doc, newer)
    boundary.call("POST", url, {**data, "expected_version": 1}, role="admin", expected=409)
    retest = boundary.call(
        "POST",
        url,
        {
            **data,
            "expected_version": 1,
            "revision_id": second["id"],
            "outcome": "not_yet_competent",
            "valid_until": None,
        },
        role="admin",
        expected=201,
    )
    visible = boundary.call("GET", url, role="admin")
    assert visible["current_version"] == 2
    assert visible["items"] == [retest, result]
    assert boundary.clients["admin"].get(f"{doc_path}/{first['id']}/file").content == PDF
    with boundary.admin.connect() as db:
        event = db.execute(
            text(
                "SELECT action, actor_user_id, new_values FROM audit_events WHERE resource_id=:id"
            ),
            {"id": UUID(result["id"])},
        ).one()
    assert event.action == "training_assessment.recorded" and event.actor_user_id == USERS["admin"]
    assert set(event.new_values) == {"row_version", "assignment_id"}
    with pytest.raises(DBAPIError, match="cannot discard training assessments"):
        command.downgrade(Config("alembic.ini"), "0067_training_sessions")
    assert boundary.call("GET", url, role="admin")["items"] == [retest, result]


def test_training_assessment_does_not_extend_document_or_tenant_access(
    boundary: Boundary,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assignment = _assignment(boundary)
    date = _complete(boundary, assignment)
    url = assignment + "/assessments"
    doc, draft, _ = document(boundary, monkeypatch)
    revision = release(boundary, doc, draft)
    data = {
        "expected_version": 0,
        "assessed_on": date,
        "outcome": "competent",
        "method": "observation",
        "findings": "Synthetic findings",
        "document_id": doc["id"],
        "revision_id": revision["id"],
    }
    admin = boundary.clients["admin"]
    assert admin.post(url, json=data, headers={"X-CSRF-Token": ""}).status_code == 403
    boundary.call("POST", url, data, role="admin", expected=201)
    boundary.call("GET", url, role="member", expected=403)
    boundary.call("GET", url + "/evidence", role="member", expected=403)
    empty = boundary.call("GET", url)
    assert (empty["items"], empty["can_record"], empty["current_version"]) == ([], False, None)
    boundary.call("GET", url + "/evidence", expected=403)
    boundary.call("POST", url, data, expected=403)
    with boundary.runtime.begin() as db:
        context(db, user=USERS["owner"], tenant=A)
        assert db.scalar(text("SELECT count(*) FROM training_assessments")) == 0
    with boundary.runtime.begin() as db:
        context(db, user=USERS["admin"], tenant=A)
        with pytest.raises(DBAPIError), db.begin_nested():
            db.execute(text("UPDATE training_assessments SET findings = 'Edited'"))
    grants = boundary.call("GET", "/qms-access/grants")
    admin_read = next(
        row
        for row in grants
        if row["user_id"] == str(USERS["admin"]) and row["capability"] == "documents.read"
    )
    boundary.call("POST", f"/qms-access/grants/{admin_read['id']}/revoke")
    assert boundary.call("GET", url, role="admin")["items"] == []
    boundary.call("GET", url + "/evidence", role="admin", expected=403)
    boundary.call("POST", "/auth/tenant", {"tenant_id": str(B)})
    boundary.call("GET", url, expected=409)
    boundary.call("GET", url.replace(f"/training/{A}/", f"/training/{B}/"), expected=404)
