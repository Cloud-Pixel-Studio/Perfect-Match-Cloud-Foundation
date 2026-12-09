"""Verify agenda execution using synthetic fixtures and the restricted database role."""

from __future__ import annotations

import os
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from typing import Any
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session
from test_internal_audit_agenda_integrity import records as records
from test_internal_audit_competence_integrity import Case
from test_internal_audit_competence_integrity import case as case
from test_internal_audit_independence_integrity import plan as plan
from test_internal_audit_integrity import (
    AUDITOR,
    MANAGER,
    REVIEWER,
    TENANT_A,
    TENANT_B,
    _authenticated,
    _engine,
    _grant,
    _request,
)
from test_internal_audit_integrity import planning_records as planning_records
from test_internal_audit_integrity import seed_identity as seed_identity
from test_internal_audit_readiness_integrity import prepared as prepared
from test_internal_audit_readiness_integrity import record as confirm_readiness
from test_internal_audit_start_integrity import _start
from test_tenant_isolation import _application_session, _client
from test_tenant_suspension_integrity import migrate

from pmc_api import audit_service
from pmc_api.database import get_db, set_request_context
from pmc_api.internal_audit_execution import (
    ActivityResult,
    ResultInput,
    list_execution,
    list_results,
    record_result,
)
from pmc_api.internal_audits import get_audit
from pmc_api.main import app

pytestmark = [
    pytest.mark.internal_audit_integrity,
    pytest.mark.skipif(
        "PMC_TEST_RUNTIME_DATABASE_URL" not in os.environ, reason="disposable PostgreSQL required"
    ),
]
Running = tuple[Case, UUID, int]


@pytest.fixture
def running(prepared: Case) -> Running:
    db = prepared.plan.records.r.db
    _grant(db, AUDITOR, "documents.read")
    row = _start((prepared, confirm_readiness(prepared)))
    set_request_context(db, user_id=AUDITOR, tenant_id=TENANT_A)
    activity = db.scalar(
        text("SELECT id FROM qms_audit_agenda_items WHERE audit_id=:id AND status='active'"),
        {"id": row.id},
    )
    assert activity is not None
    return prepared, activity, row.row_version


def _body(work: Running, **changes: Any) -> ResultInput:
    c, _, version = work
    return ResultInput.model_validate(
        {
            "operation_id": uuid4(),
            "expected_audit_version": version,
            "expected_result_version": 0,
            "outcome": "completed",
            "notes": "Sampled receiving logs and retained the inspection report.",
            "document_revision_id": c.source.revision_id,
            **changes,
        }
    )


def _record(work: Running, body: ResultInput, actor: UUID = AUDITOR) -> ActivityResult:
    c, item, _ = work
    return record_result(
        c.plan.parent, item, body, _request(), c.plan.records.r.db, _authenticated(actor)
    )


def _assert_status(error: pytest.ExceptionInfo[HTTPException], expected: int) -> None:
    assert error.value.status_code == expected


def test_linked_evidence_and_corrections_preserve_the_original_plan_and_actor(
    running: Running,
) -> None:
    c, item, version = running
    db = c.plan.records.r.db
    initial = list_execution(c.plan.parent, db, _authenticated(AUDITOR))
    assert initial.items[0].id == item and initial.items[0].can_record
    assert initial.items[0].latest is None
    submitted = _body(running)
    first = _record(running, submitted)
    assert first.actor_user_id == AUDITOR and first.result_version == 1
    assert first.document_revision_id == c.source.revision_id
    assert first.document_code_snapshot == c.source.code and first.file_sha256 == "a" * 64
    assert _record(running, submitted) == first

    second = _record(
        running,
        _body(
            running,
            expected_result_version=1,
            outcome="not_performed",
            document_revision_id=None,
            notes="Corrected scope after reconciling the sample record.",
        ),
    )
    assert second.result_version == 2 and second.document_revision_id is None
    assert list_results(c.plan.parent, item, db, _authenticated(REVIEWER)) == [second, first]
    page = list_execution(c.plan.parent, db, _authenticated(REVIEWER))
    assert not page.items[0].can_record and page.items[0].latest == second
    parent = get_audit(c.plan.parent, db, _authenticated(AUDITOR))
    assert parent.row_version == version and parent.state == "in_progress"
    with _engine("PMC_TEST_ADMIN_DATABASE_URL").connect() as conn:
        events = conn.execute(
            text(
                "SELECT actor_user_id,new_values FROM audit_events WHERE resource_id=:id "
                "AND new_values->>'execution_result_id' IS NOT NULL"
            ),
            {"id": parent.id},
        ).all()
    assert len(events) == 2
    assert all(row.actor_user_id == AUDITOR and "notes" not in row.new_values for row in events)


def test_execution_is_hidden_without_document_scope_and_denied_to_unassigned_actor(
    running: Running,
) -> None:
    c, item, _ = running
    db = c.plan.records.r.db
    with pytest.raises(HTTPException) as no_documents:
        list_execution(c.plan.parent, db, _authenticated(MANAGER))
    _assert_status(no_documents, 403)
    db.rollback()
    for capability in ("documents.read", "audits.execute"):
        _grant(db, MANAGER, capability)
    with pytest.raises(HTTPException) as unassigned:
        _record(running, _body(running), MANAGER)
    _assert_status(unassigned, 403)
    db.rollback()
    with pytest.raises(HTTPException) as foreign:
        list_results(c.plan.parent, item, db, _authenticated(MANAGER, TENANT_B))
    _assert_status(foreign, 404)


def test_missing_or_obsolete_document_does_not_complete_activity(running: Running) -> None:
    c, _, _ = running
    with pytest.raises(HTTPException) as missing:
        _record(running, _body(running, document_revision_id=uuid4()))
    _assert_status(missing, 409)
    with _engine("PMC_TEST_ADMIN_DATABASE_URL").begin() as conn:
        conn.execute(
            text(
                "UPDATE qms_documents SET status='obsolete',row_version=row_version+1,"
                "updated_at=CURRENT_TIMESTAMP WHERE id=:id"
            ),
            {"id": c.source.document_id},
        )
    with pytest.raises(HTTPException) as obsolete:
        _record(running, _body(running))
    _assert_status(obsolete, 409)
    assert (
        list_execution(c.plan.parent, c.plan.records.r.db, _authenticated(AUDITOR)).items[0].latest
        is None
    )


def test_stale_or_mismatched_retry_cannot_replace_history(running: Running) -> None:
    first = _body(running)
    _record(running, first)
    with pytest.raises(HTTPException) as changed:
        _record(running, first.model_copy(update={"notes": "Different payload."}))
    _assert_status(changed, 409)
    with pytest.raises(HTTPException) as stale:
        _record(running, _body(running))
    _assert_status(stale, 409)


def test_database_rejects_result_rewrite_and_ledger_failure_rolls_back_insert(
    running: Running,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    c, item, _ = running
    db = c.plan.records.r.db
    stored = _record(running, _body(running))
    set_request_context(db, user_id=AUDITOR, tenant_id=TENANT_A)
    with pytest.raises(DBAPIError):
        db.execute(text("UPDATE qms_audit_activity_results SET notes='rewrite'"))
    db.rollback()

    def fail(*_: object, **__: object) -> None:
        raise RuntimeError("synthetic ledger failure")

    monkeypatch.setattr(audit_service, "record_internal_audit", fail)
    with pytest.raises(RuntimeError, match="synthetic ledger failure"):
        _record(running, _body(running, expected_result_version=1))
    assert list_results(c.plan.parent, item, db, _authenticated(AUDITOR)) == [stored]


def test_execution_rest_routes_require_session_and_csrf(
    running: Running,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def runtime_db() -> Iterator[Session]:
        with Session(_engine("PMC_TEST_RUNTIME_DATABASE_URL")) as db:
            yield db

    c, item, _ = running
    monkeypatch.setitem(app.dependency_overrides, get_db, runtime_db)
    token, csrf = _application_session(AUDITOR, TENANT_A)
    url = f"/internal-audits/audits/{c.plan.parent}/execution/{item}/results"
    command = _body(running).model_dump(mode="json")
    assert _client().post(url, json=command).status_code == 401
    with _client(token, csrf) as client:
        assert client.post(url, json=command).status_code == 403
        stored = client.post(url, json=command, headers={"X-CSRF-Token": csrf})
        assert stored.status_code == 201 and stored.headers["Cache-Control"] == "private, no-store"
        assert client.get(url).json() == [stored.json()]


def test_populated_execution_history_blocks_downgrade(running: Running) -> None:
    c, item, _ = running
    saved = _record(running, _body(running))
    refused = migrate("0079_internal_audit_start", "downgrade")
    assert refused.returncode != 0
    assert "cannot discard internal audit activity results" in refused.stderr
    assert list_results(c.plan.parent, item, c.plan.records.r.db, _authenticated(AUDITOR)) == [
        saved
    ]


def test_concurrent_same_id_creates_one_result_and_one_audit_event(running: Running) -> None:
    c, item, _ = running
    body = _body(running)
    engine = _engine("PMC_TEST_RUNTIME_DATABASE_URL")
    barrier = Barrier(2, timeout=10)

    def submit() -> ActivityResult:
        with Session(engine) as db:
            barrier.wait()
            return record_result(c.plan.parent, item, body, _request(), db, _authenticated(AUDITOR))

    try:
        with ThreadPoolExecutor(max_workers=2) as threads:
            left, right = [threads.submit(submit) for _ in range(2)]
            assert left.result(timeout=20) == right.result(timeout=20)
    finally:
        engine.dispose()
    with _engine("PMC_TEST_ADMIN_DATABASE_URL").connect() as conn:
        assert (
            conn.scalar(
                text(
                    "SELECT count(*) FROM audit_events WHERE new_values->>'execution_result_id'=:id"
                ),
                {"id": str(body.operation_id)},
            )
            == 1
        )
