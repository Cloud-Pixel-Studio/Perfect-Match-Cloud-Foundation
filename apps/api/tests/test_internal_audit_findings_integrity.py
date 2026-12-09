"""Exercise finding provenance, corrections and tenant boundaries in PostgreSQL."""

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
from test_internal_audit_competence_integrity import case as case
from test_internal_audit_execution_integrity import Running, _body, _record
from test_internal_audit_execution_integrity import running as running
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
from test_tenant_isolation import _application_session, _client
from test_tenant_suspension_integrity import migrate

from pmc_api import audit_service
from pmc_api.database import get_db, set_request_context
from pmc_api.internal_audit_findings import (
    Finding,
    FindingInput,
    Withdrawal,
    criteria_for_activity,
    list_findings,
    record_finding,
    withdraw_finding,
)
from pmc_api.main import app

pytestmark = [
    pytest.mark.internal_audit_integrity,
    pytest.mark.skipif(
        "PMC_TEST_RUNTIME_DATABASE_URL" not in os.environ, reason="disposable PostgreSQL required"
    ),
]

Sample = tuple[Running, FindingInput]


@pytest.fixture
def sample(running: Running) -> Sample:
    c, item, _ = running
    result = _record(running, _body(running))
    choices = criteria_for_activity(
        c.plan.parent, item, c.plan.records.r.db, _authenticated(AUDITOR)
    )
    assert len(choices) == 1
    return running, FindingInput(
        id=uuid4(),
        source_result_id=result.id,
        criterion_id=choices[0].id,
        classification="nonconformity",
        title="Incomplete receiving records",
        observations="Two sampled receiving records omitted the required inspection disposition.",
    )


def _save(sample: Sample, actor: UUID = AUDITOR) -> Finding:
    (c, item, _), body = sample
    return record_finding(
        c.plan.parent, item, body, _request(), c.plan.records.r.db, _authenticated(actor)
    )


def test_finding_keeps_original_criterion_result_and_authorship(sample: Sample) -> None:
    (c, item, _), body = sample
    saved = _save(sample)
    assert saved.source_result_id == body.source_result_id and saved.source_result_version == 1
    assert saved.criterion_title == "Receiving criterion" and saved.criterion_reference == "RCV"
    assert saved.author_id == AUDITOR and saved.withdrawn_at is None
    assert _save(sample) == saved
    got = list_findings(c.plan.parent, item, c.plan.records.r.db, _authenticated(REVIEWER))
    assert got.items == [saved] and not got.can_record and not got.can_withdraw
    with _engine("PMC_TEST_ADMIN_DATABASE_URL").connect() as conn:
        event = conn.execute(
            text(
                "SELECT actor_user_id,new_values FROM audit_events "
                "WHERE new_values->>'finding_id'=:id"
            ),
            {"id": str(saved.id)},
        ).one()
    assert event.actor_user_id == AUDITOR
    assert event.new_values["finding_result_id"] == str(saved.source_result_id)
    assert "observations" not in event.new_values and "title" not in event.new_values


def test_superseded_result_stays_linked_but_cannot_start_another_finding(sample: Sample) -> None:
    work, body = sample
    c, item, _ = work
    saved = _save(sample)
    later = _record(
        work,
        _body(
            work,
            expected_result_version=1,
            outcome="not_performed",
            document_revision_id=None,
            notes="Reconciled the activity.",
        ),
    )
    snapshot = list_findings(c.plan.parent, item, c.plan.records.r.db, _authenticated(AUDITOR))
    assert snapshot.latest_result_id == later.id and snapshot.items == [saved]
    assert not snapshot.can_record and snapshot.can_withdraw
    with pytest.raises(HTTPException) as stale:
        _save((work, body.model_copy(update={"id": uuid4()})))
    assert stale.value.status_code == 409
    with pytest.raises(HTTPException) as skipped:
        _save((work, body.model_copy(update={"id": uuid4(), "source_result_id": later.id})))
    assert skipped.value.status_code == 409


def test_cut_scope_assignment_and_tenant_boundaries(sample: Sample) -> None:
    work, body = sample
    c, item, _ = work
    db = c.plan.records.r.db
    _grant(db, REVIEWER, "audits.execute")
    with pytest.raises(HTTPException) as other:
        _save(sample, REVIEWER)
    assert other.value.status_code == 403
    with pytest.raises(HTTPException) as foreign:
        list_findings(c.plan.parent, item, db, _authenticated(MANAGER, TENANT_B))
    assert foreign.value.status_code == 404
    with pytest.raises(HTTPException) as unknown_criterion:
        _save((work, body.model_copy(update={"criterion_id": uuid4()})))
    assert unknown_criterion.value.status_code == 409


def test_reasoned_withdrawal_is_idempotent_and_still_visible(sample: Sample) -> None:
    (c, item, _), body = sample
    db = c.plan.records.r.db
    saved = _save(sample)
    reason = Withdrawal(reason="Correct the finding after reconciling the original sample.")

    def withdraw(command: Withdrawal) -> Finding:
        return withdraw_finding(
            c.plan.parent, item, body.id, command, _request(), db, _authenticated(AUDITOR)
        )

    retired = withdraw(reason)
    assert retired.withdrawal_reason == reason.reason and retired.withdrawn_at
    assert (
        retired.observations == saved.observations
        and retired.source_result_id == saved.source_result_id
    )
    assert withdraw(reason) == retired
    with pytest.raises(HTTPException) as rewrite:
        withdraw(Withdrawal(reason="Replace the stored reason."))
    assert rewrite.value.status_code == 409
    set_request_context(db, user_id=AUDITOR, tenant_id=TENANT_A)
    with pytest.raises(DBAPIError):
        db.execute(text("UPDATE qms_audit_findings SET observations='rewrite'"))
    db.rollback()
    assert list_findings(c.plan.parent, item, db, _authenticated(REVIEWER)).items == [retired]


def test_finding_is_rolled_back_when_ledger_fails(
    sample: Sample, monkeypatch: pytest.MonkeyPatch
) -> None:
    (c, item, _), _ = sample

    def fail(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("synthetic ledger failure")

    monkeypatch.setattr(audit_service, "record_internal_audit", fail)
    with pytest.raises(RuntimeError, match="synthetic ledger failure"):
        _save(sample)
    assert (
        list_findings(c.plan.parent, item, c.plan.records.r.db, _authenticated(AUDITOR)).items == []
    )


def test_session_csrf_and_destructive_downgrade_guard(
    sample: Sample, monkeypatch: pytest.MonkeyPatch
) -> None:
    def runtime_db() -> Iterator[Session]:
        with Session(_engine("PMC_TEST_RUNTIME_DATABASE_URL")) as db:
            yield db

    (c, item, _), body = sample
    monkeypatch.setitem(app.dependency_overrides, get_db, runtime_db)
    token, csrf = _application_session(AUDITOR, TENANT_A)
    url = f"/internal-audits/audits/{c.plan.parent}/execution/{item}/findings"
    command = body.model_dump(mode="json")
    assert _client().post(url, json=command).status_code == 401
    with _client(token, csrf) as client:
        assert client.post(url, json=command).status_code == 403
        saved = client.post(url, json=command, headers={"X-CSRF-Token": csrf})
        assert saved.status_code == 201 and saved.headers["Cache-Control"] == "private, no-store"
        refused = migrate("0080_audit_activity_results", "downgrade")
        assert refused.returncode != 0 and "cannot discard audit findings" in refused.stderr
        assert client.get(url).json()["items"] == [saved.json()]


def test_two_requests_with_same_finding_id_share_one_entry(sample: Sample) -> None:
    (c, item, _), body = sample
    barrier = Barrier(2, timeout=10)
    engine = _engine("PMC_TEST_RUNTIME_DATABASE_URL")

    def submit() -> Finding:
        with Session(engine) as db:
            barrier.wait()
            return record_finding(
                c.plan.parent, item, body, _request(), db, _authenticated(AUDITOR)
            )

    try:
        with ThreadPoolExecutor(max_workers=2) as threads:
            first, second = [threads.submit(submit) for _ in range(2)]
            assert first.result(timeout=20) == second.result(timeout=20)
    finally:
        engine.dispose()
    with _engine("PMC_TEST_ADMIN_DATABASE_URL").connect() as conn:
        assert (
            conn.scalar(
                text("SELECT count(*) FROM audit_events WHERE new_values->>'finding_id'=:id"),
                {"id": str(body.id)},
            )
            == 1
        )
