"""Verify immutable audit readiness in synthetic PostgreSQL under the runtime role."""

from __future__ import annotations

import os
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session
from test_internal_audit_agenda_integrity import records as records
from test_internal_audit_competence_integrity import Case
from test_internal_audit_competence_integrity import case as case
from test_internal_audit_competence_integrity import record as assess_competence
from test_internal_audit_independence_integrity import plan as plan
from test_internal_audit_independence_integrity import record as assess_independence
from test_internal_audit_integrity import (
    AUDITOR,
    MANAGER,
    OWNER,
    REVIEWER,
    TENANT_A,
    TENANT_B,
    _actor,
    _authenticated,
    _engine,
    _grant,
    _request,
)
from test_internal_audit_integrity import planning_records as planning_records
from test_internal_audit_integrity import seed_identity as seed_identity
from test_tenant_isolation import _application_session, _client

from pmc_api import audit_service
from pmc_api.database import get_db, set_request_context
from pmc_api.internal_audit_readiness import (
    ReadinessInput,
    ReadinessReceipt,
    ReadinessSummary,
    get_readiness,
    record_readiness,
)
from pmc_api.internal_audits import (
    InternalAuditPatch,
    ProgramTransition,
    get_audit,
    get_program,
    transition_program,
    update_audit,
)
from pmc_api.main import app
from pmc_api.qms_access import revoke_grant

pytestmark = [
    pytest.mark.internal_audit_integrity,
    pytest.mark.skipif(
        "PMC_TEST_RUNTIME_DATABASE_URL" not in os.environ, reason="disposable PostgreSQL required"
    ),
]


@pytest.fixture
def prepared(case: Case) -> Case:
    db = case.plan.records.r.db
    audit = get_audit(case.plan.parent, db, _authenticated(REVIEWER))
    assert audit.program_id is not None
    program = get_program(audit.program_id, db, _authenticated(REVIEWER))
    transition_program(
        _request(),
        program.id,
        ProgramTransition(
            expected_version=program.row_version,
            target_state="approved",
            decision="Reviewed the synthetic annual audit program",
        ),
        db,
        _authenticated(REVIEWER),
    )
    _grant(db, AUDITOR, "audits.execute")
    assess_independence(case.plan)
    assess_competence(case)
    return case


def snapshot(c: Case) -> ReadinessSummary:
    return get_readiness(c.plan.parent, c.plan.records.r.db, _authenticated(REVIEWER))


def record(c: Case, **versions: int) -> ReadinessReceipt:
    body = ReadinessInput.model_validate(
        {
            "source_audit_version": c.plan.version,
            "independence_version": 1,
            "competence_version": 1,
            **versions,
        }
    )
    return record_readiness(
        c.plan.parent, body, _request(), c.plan.records.r.db, _authenticated(REVIEWER)
    )


def test_blocked_plan_requires_separate_reviews_and_explicit_execution_access(case: Case) -> None:
    assert {"independence", "execution_access", "competence"} <= set(snapshot(case).blockers)
    with pytest.raises(HTTPException) as raised:
        record(case)
    assert raised.value.status_code == 409
    assert snapshot(case).latest_receipt is None


def test_receipt_and_event_preserve_plan_and_actor(prepared: Case) -> None:
    assert snapshot(prepared).can_record
    saved = record(prepared)
    assert saved.reviewer_user_id == REVIEWER
    assert saved.reviewer_name_snapshot == str(REVIEWER)
    assert saved.source_audit_version == prepared.plan.version
    assert saved.independence_version == saved.competence_version == 1
    actual = snapshot(prepared)
    assert actual.latest_receipt == saved
    assert not actual.can_record
    assert actual.blockers == ["already_recorded"]

    db = prepared.plan.records.r.db
    parent = get_audit(prepared.plan.parent, db, _authenticated(MANAGER))
    assert parent.state == "planned" and parent.actual_start is None
    assert parent.row_version == prepared.plan.version
    with _engine("PMC_TEST_ADMIN_DATABASE_URL").connect() as connection:
        event = connection.execute(
            text(
                "SELECT actor_user_id,new_values FROM audit_events "
                "WHERE new_values->>'readiness_receipt_id'=:id"
            ),
            {"id": str(saved.id)},
        ).one()
    assert event.actor_user_id == REVIEWER
    assert event.new_values["decision"] == "confirm_readiness"


def test_replacement_assessments_never_reuse_an_old_confirmation(prepared: Case) -> None:
    first = record(prepared)
    assess_competence(prepared, 1, "withdrawn")
    assert "competence" in snapshot(prepared).blockers
    assert snapshot(prepared).latest_receipt == first
    with pytest.raises(HTTPException) as stale:
        record(prepared)
    assert stale.value.status_code == 409

    assess_competence(prepared, 2)
    assert snapshot(prepared).can_record
    second = record(prepared, competence_version=3)
    assert second.id != first.id
    assert snapshot(prepared).latest_receipt == second

    update_audit(
        _request(),
        prepared.plan.parent,
        InternalAuditPatch(expected_version=prepared.plan.version, objective="Revised sample"),
        prepared.plan.records.r.db,
        _authenticated(MANAGER),
    )
    assert "independence" in snapshot(prepared).blockers
    assert not snapshot(prepared).can_record
    assert snapshot(prepared).latest_receipt == second


def test_only_current_independent_signer_can_confirm_and_foreign_lookup_is_hidden(
    prepared: Case,
) -> None:
    db = prepared.plan.records.r.db
    for capability in ("audits.review", "documents.read"):
        _grant(db, MANAGER, capability)
    other = get_readiness(prepared.plan.parent, db, _authenticated(MANAGER))
    assert other.blockers == ["independent_signer"] and not other.can_record
    assert other.current_assessments is not None
    with pytest.raises(HTTPException) as denied:
        record_readiness(
            prepared.plan.parent, other.current_assessments, _request(), db, _authenticated(MANAGER)
        )
    assert denied.value.status_code == 409
    db.rollback()

    read_only = get_readiness(prepared.plan.parent, db, _authenticated(AUDITOR))
    assert read_only.blockers == ["review_access"] and read_only.current_assessments is None
    body = snapshot(prepared).current_assessments
    assert body is not None
    with pytest.raises(HTTPException) as missing_permission:
        record_readiness(prepared.plan.parent, body, _request(), db, _authenticated(AUDITOR))
    assert missing_permission.value.status_code == 403
    db.rollback()

    with _engine("PMC_TEST_ADMIN_DATABASE_URL").connect() as connection:
        foreign_id = connection.scalar(
            text("SELECT id FROM qms_internal_audits WHERE tenant_id=:tenant LIMIT 1"),
            {"tenant": TENANT_B},
        )
    assert foreign_id is not None
    with pytest.raises(HTTPException) as hidden:
        get_readiness(foreign_id, db, _authenticated(REVIEWER))
    assert hidden.value.status_code == 404


def test_obsolete_competence_document_blocks_the_write(prepared: Case) -> None:
    assert snapshot(prepared).can_record
    with _engine("PMC_TEST_ADMIN_DATABASE_URL").begin() as connection:
        connection.execute(
            text(
                "UPDATE qms_documents SET status='obsolete',row_version=row_version+1,"
                "updated_at=CURRENT_TIMESTAMP WHERE id=:id"
            ),
            {"id": prepared.source.document_id},
        )
    assert "competence" in snapshot(prepared).blockers
    with pytest.raises(HTTPException) as failure:
        record(prepared)
    assert failure.value.status_code == 409


def test_revocation_after_preflight_blocks_confirmation(prepared: Case) -> None:
    assert snapshot(prepared).can_record
    with _engine("PMC_TEST_ADMIN_DATABASE_URL").connect() as connection:
        grant = connection.scalar(
            text(
                "SELECT id FROM qms_access_grants WHERE tenant_id=:tenant AND user_id=:auditor "
                "AND capability='audits.execute' AND status='active'"
            ),
            {"tenant": TENANT_A, "auditor": AUDITOR},
        )
    assert grant is not None
    db = prepared.plan.records.r.db
    set_request_context(db, user_id=OWNER, tenant_id=TENANT_A)
    revoke_grant(db, _actor(OWNER, "owner"), uuid4(), grant)
    with pytest.raises(HTTPException) as denied:
        record(prepared)
    assert denied.value.status_code == 409
    assert snapshot(prepared).latest_receipt is None
    assert "execution_access" in snapshot(prepared).blockers


def test_http_requires_session_and_csrf_and_returns_private_receipt(
    prepared: Case, monkeypatch: pytest.MonkeyPatch
) -> None:
    def runtime_db() -> Iterator[Session]:
        with Session(_engine("PMC_TEST_RUNTIME_DATABASE_URL")) as db:
            yield db

    monkeypatch.setitem(app.dependency_overrides, get_db, runtime_db)
    token, csrf = _application_session(REVIEWER, TENANT_A)
    path = f"/internal-audits/audits/{prepared.plan.parent}/readiness"
    assert _client().get(path).status_code == 401
    with _client(token, csrf) as client:
        preview = client.get(path)
        assert preview.status_code == 200
        assert preview.headers["Cache-Control"] == "private, no-store"
        payload = preview.json()["current_assessments"]
        assert client.post(path, json=payload).status_code == 403
        created = client.post(path, json=payload, headers={"X-CSRF-Token": csrf})
        assert created.status_code == 201
        assert created.headers["Cache-Control"] == "private, no-store"
        assert client.get(path).json()["latest_receipt"] == created.json()


def test_runtime_cannot_forge_or_change_confirmation(prepared: Case) -> None:
    db = prepared.plan.records.r.db
    saved = record(prepared)
    for statement in (
        "UPDATE qms_audit_readiness_receipts SET reviewer_name_snapshot='forged'",
        "DELETE FROM qms_audit_readiness_receipts",
        "TRUNCATE qms_audit_readiness_receipts",
    ):
        set_request_context(db, user_id=REVIEWER, tenant_id=TENANT_A)
        with pytest.raises(DBAPIError):
            db.execute(text(statement))
        db.rollback()
    set_request_context(db, user_id=REVIEWER, tenant_id=TENANT_A)
    with pytest.raises(DBAPIError):
        db.execute(
            text("""
INSERT INTO qms_audit_readiness_receipts
 (id,audit_id,tenant_id,unit_id,source_audit_version,independence_version,
  competence_version,reviewer_user_id)
VALUES (:id,:audit,:tenant,:unit,:version,1,1,:false_reviewer)
"""),
            {
                "id": uuid4(),
                "audit": saved.audit_id,
                "tenant": TENANT_A,
                "unit": saved.unit_id,
                "version": saved.source_audit_version,
                "false_reviewer": MANAGER,
            },
        )
    db.rollback()
    assert snapshot(prepared).latest_receipt == saved


def test_audit_event_failure_rolls_back_receipt(
    prepared: Case, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fail(**_: object) -> None:
        raise RuntimeError("synthetic audit ledger unavailable")

    monkeypatch.setattr(audit_service, "record_internal_audit", lambda *_, **kw: fail(**kw))
    with pytest.raises(RuntimeError, match="synthetic audit ledger unavailable"):
        record(prepared)
    assert snapshot(prepared).latest_receipt is None
    assert snapshot(prepared).can_record


def test_concurrent_retry_persists_one_receipt(prepared: Case) -> None:
    start = Barrier(2, timeout=10)
    command = snapshot(prepared).current_assessments
    assert command is not None

    def submit() -> int:
        with Session(_engine("PMC_TEST_RUNTIME_DATABASE_URL")) as db:
            start.wait()
            try:
                record_readiness(
                    prepared.plan.parent, command, _request(), db, _authenticated(REVIEWER)
                )
            except HTTPException as error:
                return error.status_code
            return 201

    with ThreadPoolExecutor(max_workers=2) as threads:
        first = threads.submit(submit)
        second = threads.submit(submit)
        assert sorted([first.result(timeout=20), second.result(timeout=20)]) == [201, 409]
    db = prepared.plan.records.r.db
    db.rollback()
    set_request_context(db, user_id=REVIEWER, tenant_id=TENANT_A)
    assert db.scalar(text("SELECT count(*) FROM qms_audit_readiness_receipts")) == 1
