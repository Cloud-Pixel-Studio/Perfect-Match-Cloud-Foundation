"""Confirm audit start under the restricted runtime role and preserve its reviewed plan."""

from __future__ import annotations

import os
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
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
from test_internal_audit_readiness_integrity import prepared as prepared
from test_internal_audit_readiness_integrity import record as confirm_readiness
from test_tenant_isolation import _application_session, _client

from pmc_api import audit_service
from pmc_api.database import get_db, set_request_context
from pmc_api.internal_audit_readiness import (
    ReadinessReceipt,
    StartInput,
    get_readiness,
    start_audit,
)
from pmc_api.internal_audits import (
    InternalAuditPatch,
    InternalAuditResponse,
    get_audit,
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
def confirmed(prepared: Case) -> tuple[Case, ReadinessReceipt]:
    _grant(prepared.plan.records.r.db, AUDITOR, "documents.read")
    return prepared, confirm_readiness(prepared)


def _body(receipt: ReadinessReceipt) -> StartInput:
    return StartInput(
        expected_version=receipt.source_audit_version, readiness_receipt_id=receipt.id
    )


def _start(
    sample: tuple[Case, ReadinessReceipt],
    actor: UUID = AUDITOR,
) -> InternalAuditResponse:
    case, receipt = sample
    return start_audit(
        case.plan.parent, _body(receipt), _request(), case.plan.records.r.db, _authenticated(actor)
    )


def test_lead_can_start_confirmed_plan_and_auditors_can_find_original_receipt(
    confirmed: tuple[Case, ReadinessReceipt],
) -> None:
    c, receipt = confirmed
    db = c.plan.records.r.db
    summary = get_readiness(c.plan.parent, db, _authenticated(AUDITOR))
    assert summary.start and summary.start.receipt_id == receipt.id and not summary.start.blockers
    assert not summary.can_record
    started = _start(confirmed)
    assert started.state == "in_progress" and started.actual_start is not None
    assert started.row_version == c.plan.version + 1
    assert started.start_readiness_id == receipt.id and started.actual_end is None
    assert started.lead_auditor_user_id == AUDITOR
    with _engine("PMC_TEST_ADMIN_DATABASE_URL").connect() as conn:
        event = conn.execute(
            text(
                "SELECT actor_user_id,new_values FROM audit_events "
                "WHERE resource_id=:id AND new_values->>'decision'='start_confirmed_audit'"
            ),
            {"id": started.id},
        ).one()
    assert event.actor_user_id == AUDITOR
    assert event.new_values["start_readiness_id"] == str(receipt.id)
    info = get_readiness(c.plan.parent, db, _authenticated(REVIEWER))
    assert info.latest_receipt == receipt and info.start is None


def test_lead_cannot_start_without_confirmation_or_document_access(prepared: Case) -> None:
    db = prepared.plan.records.r.db
    body = StartInput(expected_version=prepared.plan.version, readiness_receipt_id=uuid4())
    with pytest.raises(HTTPException) as missing_documents:
        start_audit(prepared.plan.parent, body, _request(), db, _authenticated(AUDITOR))
    assert missing_documents.value.status_code == 403
    _grant(db, AUDITOR, "documents.read")
    summary = get_readiness(prepared.plan.parent, db, _authenticated(AUDITOR))
    assert summary.start and "current_confirmation" in summary.start.blockers
    with pytest.raises(HTTPException) as missing_confirmation:
        start_audit(prepared.plan.parent, body, _request(), db, _authenticated(AUDITOR))
    assert missing_confirmation.value.status_code == 409
    assert get_audit(prepared.plan.parent, db, _authenticated(AUDITOR)).state == "planned"


def test_other_auditors_and_foreign_company_cannot_start(
    confirmed: tuple[Case, ReadinessReceipt],
) -> None:
    c, receipt = confirmed
    db = c.plan.records.r.db
    _grant(db, REVIEWER, "audits.execute")
    assert get_readiness(c.plan.parent, db, _authenticated(REVIEWER)).start is None
    with pytest.raises(HTTPException) as nonlead:
        _start(confirmed, REVIEWER)
    assert nonlead.value.status_code == 403
    db.rollback()
    with pytest.raises(HTTPException) as foreign:
        start_audit(
            c.plan.parent, _body(receipt), _request(), db, _authenticated(MANAGER, TENANT_B)
        )
    assert foreign.value.status_code == 404


def test_review_revocation_after_preflight_blocks_start(
    confirmed: tuple[Case, ReadinessReceipt],
) -> None:
    c, _ = confirmed
    db = c.plan.records.r.db
    assert get_readiness(c.plan.parent, db, _authenticated(AUDITOR)).start
    set_request_context(db, user_id=OWNER, tenant_id=TENANT_A)
    grant_id = db.scalar(
        text(
            "SELECT id FROM qms_access_grants WHERE user_id=:reviewer "
            "AND capability='audits.review' AND status='active'"
        ),
        {"reviewer": REVIEWER},
    )
    assert grant_id is not None
    revoke_grant(db, _actor(OWNER, "owner"), uuid4(), grant_id)
    preview = get_readiness(c.plan.parent, db, _authenticated(AUDITOR))
    assert preview.start and preview.start.blockers == ["current_responsibilities"]
    with pytest.raises(HTTPException) as revoked:
        _start(confirmed)
    assert revoked.value.status_code == 409


def test_reviewer_role_change_invalidates_effective_review_authority(
    confirmed: tuple[Case, ReadinessReceipt],
) -> None:
    c, _ = confirmed
    admin = _engine("PMC_TEST_ADMIN_DATABASE_URL")
    scope = {"tenant": TENANT_A, "user": REVIEWER}
    with admin.begin() as conn:
        initial_role = conn.scalar(
            text("SELECT role FROM memberships WHERE tenant_id=:tenant AND user_id=:user"), scope
        )
        conn.execute(
            text("UPDATE memberships SET role='auditor' WHERE tenant_id=:tenant AND user_id=:user"),
            scope,
        )
    try:
        preview = get_readiness(c.plan.parent, c.plan.records.r.db, _authenticated(AUDITOR))
        assert preview.start and "current_responsibilities" in preview.start.blockers
        with pytest.raises(HTTPException) as changed:
            _start(confirmed)
        assert changed.value.status_code == 409
    finally:
        with admin.begin() as conn:
            conn.execute(
                text("UPDATE memberships SET role=:role WHERE tenant_id=:tenant AND user_id=:user"),
                {**scope, "role": initial_role},
            )
        admin.dispose()


def test_withdrawn_independence_or_obsolete_evidence_blocks_start(
    confirmed: tuple[Case, ReadinessReceipt],
) -> None:
    c, _ = confirmed
    db = c.plan.records.r.db
    with _engine("PMC_TEST_ADMIN_DATABASE_URL").begin() as conn:
        conn.execute(
            text(
                "UPDATE qms_documents SET status='obsolete',row_version=row_version+1,"
                "updated_at=CURRENT_TIMESTAMP WHERE id=:id"
            ),
            {"id": c.source.document_id},
        )
    preview = get_readiness(c.plan.parent, db, _authenticated(AUDITOR))
    assert preview.start and preview.start.blockers == ["current_competence"]
    with pytest.raises(HTTPException) as obsolete:
        _start(confirmed)
    assert obsolete.value.status_code == 409
    assess_independence(c.plan, 1, "withdrawn")
    preview = get_readiness(c.plan.parent, db, _authenticated(AUDITOR))
    assert preview.start and "current_confirmation" in preview.start.blockers
    with pytest.raises(HTTPException) as withdrawn:
        _start(confirmed)
    assert withdrawn.value.status_code == 409


def test_direct_sql_cannot_modify_plan_or_forge_date_at_start(
    confirmed: tuple[Case, ReadinessReceipt],
) -> None:
    c, receipt = confirmed
    db = c.plan.records.r.db
    for command in (
        "UPDATE qms_internal_audits SET name='tampered plan',state='in_progress',"
        "start_readiness_id=:receipt,row_version=row_version+1 WHERE id=:audit",
        "UPDATE qms_internal_audits SET actual_start=CURRENT_DATE-90,state='in_progress',"
        "start_readiness_id=:receipt,row_version=row_version+1 WHERE id=:audit",
    ):
        set_request_context(db, user_id=AUDITOR, tenant_id=TENANT_A)
        with pytest.raises(DBAPIError):
            db.execute(text(command), {"receipt": receipt.id, "audit": c.plan.parent})
        db.rollback()
    started = _start(confirmed)
    with pytest.raises(HTTPException) as change:
        update_audit(
            _request(),
            started.id,
            InternalAuditPatch(expected_version=started.row_version, objective="Late change"),
            db,
            _authenticated(MANAGER),
        )
    assert change.value.status_code == 409


def test_start_rolls_back_when_audit_event_fails(
    confirmed: tuple[Case, ReadinessReceipt], monkeypatch: pytest.MonkeyPatch
) -> None:
    def fail(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("synthetic event failure")

    monkeypatch.setattr(audit_service, "record_internal_audit", fail)
    with pytest.raises(RuntimeError, match="synthetic event failure"):
        _start(confirmed)
    c, _ = confirmed
    parent = get_audit(c.plan.parent, c.plan.records.r.db, _authenticated(AUDITOR))
    assert parent.state == "planned" and parent.actual_start is None
    assert parent.start_readiness_id is None


def test_start_csrf_matches_the_session(
    confirmed: tuple[Case, ReadinessReceipt], monkeypatch: pytest.MonkeyPatch
) -> None:
    def runtime_db() -> Iterator[Session]:
        with Session(_engine("PMC_TEST_RUNTIME_DATABASE_URL")) as db:
            yield db

    c, receipt = confirmed
    monkeypatch.setitem(app.dependency_overrides, get_db, runtime_db)
    token, csrf = _application_session(AUDITOR, TENANT_A)
    path = f"/internal-audits/audits/{c.plan.parent}/start"
    body = _body(receipt).model_dump(mode="json")
    assert _client().post(path, json=body).status_code == 401
    with _client(token, csrf) as client:
        assert client.post(path, json=body).status_code == 403
        result = client.post(path, json=body, headers={"X-CSRF-Token": csrf})
        assert result.status_code == 200
        assert result.json()["start_readiness_id"] == str(receipt.id)
        assert result.headers["Cache-Control"] == "private, no-store"


def test_one_start_survives_concurrent_requests(confirmed: tuple[Case, ReadinessReceipt]) -> None:
    c, receipt = confirmed
    barrier = Barrier(2, timeout=10)
    engine = _engine("PMC_TEST_RUNTIME_DATABASE_URL")

    def submit() -> int:
        with Session(engine) as db:
            barrier.wait()
            try:
                start_audit(c.plan.parent, _body(receipt), _request(), db, _authenticated(AUDITOR))
            except HTTPException as error:
                return error.status_code
            return 200

    try:
        with ThreadPoolExecutor(max_workers=2) as threads:
            results = [threads.submit(submit), threads.submit(submit)]
            assert sorted(task.result(timeout=20) for task in results) == [200, 409]
    finally:
        engine.dispose()
    with _engine("PMC_TEST_ADMIN_DATABASE_URL").connect() as conn:
        assert (
            conn.scalar(
                text(
                    "SELECT count(*) FROM audit_events WHERE resource_id=:audit "
                    "AND new_values->>'decision'='start_confirmed_audit'"
                ),
                {"audit": c.plan.parent},
            )
            == 1
        )
