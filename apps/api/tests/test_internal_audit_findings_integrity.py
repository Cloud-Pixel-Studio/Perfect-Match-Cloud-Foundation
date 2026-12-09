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
    OWNER,
    REVIEWER,
    TENANT_A,
    TENANT_B,
    UNIT_A,
    UNIT_A_OTHER,
    _actor,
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

from pmc_api import audit_service, capa
from pmc_api.database import get_db, set_request_context
from pmc_api.internal_audit_findings import (
    Finding,
    FindingInput,
    LinkedNCR,
    NCRIntake,
    Withdrawal,
    create_finding_ncr,
    criteria_for_activity,
    finding_ncr_processes,
    list_findings,
    ncr_audit_origin,
    record_finding,
    withdraw_finding,
)
from pmc_api.main import app
from pmc_api.nonconformities import NCRPatch, get_ncr, update_ncr
from pmc_api.processes import ProcessInput, create_process
from pmc_api.qms_access import revoke_grant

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
    c.plan.records.r.db.rollback()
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


@pytest.fixture
def ncr_ready(sample: Sample) -> tuple[Sample, NCRIntake]:
    (c, _, _), _ = sample
    db = c.plan.records.r.db
    for capability in (
        "ncr.read",
        "ncr.manage",
        "processes.read",
        "documents.read",
    ):
        _grant(db, MANAGER, capability)
    set_request_context(db, user_id=MANAGER, tenant_id=TENANT_A)
    process = create_process(
        db,
        _actor(MANAGER, "member"),
        uuid4(),
        ProcessInput(unit_id=UNIT_A, code=f"REC-{uuid4().hex[:8]}", name="Receiving inspection"),
    )
    _save(sample)
    return sample, NCRIntake(
        process_id=process.id,
        code=f"NCR-RECEIVING-{uuid4().hex[:8]}",
        severity="major",
        title="Missing receiving disposition",
        description="Review the receiving inspection records and document disposition.",
    )


def test_finding_ncr_is_visible_in_both_workspaces_and_replays_after_edit(
    ncr_ready: tuple[Sample, NCRIntake],
) -> None:
    ((c, item, _), finding), command = ncr_ready
    db = c.plan.records.r.db
    auth = _authenticated(MANAGER)
    options = finding_ncr_processes(c.plan.parent, item, finding.id, db, auth, "inspection")
    assert not options.fixed and command.process_id in [option.id for option in options.items]
    assert finding_ncr_processes(c.plan.parent, item, finding.id, db, auth, "unrelated").items == []
    request = _request()
    linked = create_finding_ncr(c.plan.parent, item, finding.id, command, request, db, auth)
    assert linked.state == "draft"
    draft = get_ncr(db, auth, linked.id)
    assert draft.process_id == command.process_id and draft.source_type == "audit"
    assert draft.description == command.description and draft.description != finding.observations
    page = list_findings(c.plan.parent, item, db, auth)
    assert page.can_create_ncr and page.items[0].linked_ncr == linked
    origin = ncr_audit_origin(linked.id, db, auth)
    assert origin is not None and origin.finding_id == finding.id
    assert origin.source_result_version == 1 and origin.criterion_reference == "RCV"

    with _engine("PMC_TEST_ADMIN_DATABASE_URL").connect() as conn:
        from_both = conn.execute(
            text("SELECT action,actor_user_id FROM audit_events WHERE request_id=:request"),
            {"request": request.state.request_id},
        ).all()
    assert set(from_both) == {("internal_audit.updated", MANAGER), ("ncr.created", MANAGER)}
    update_ncr(
        db,
        _actor(MANAGER, "member"),
        uuid4(),
        linked.id,
        NCRPatch(
            expected_version=1,
            severity="critical",
            description="Updated in case review.",
        ),
    )
    withdraw_finding(
        c.plan.parent,
        item,
        finding.id,
        Withdrawal(reason="Reconcile the source sample."),
        _request(),
        db,
        _authenticated(AUDITOR),
    )
    replayed = create_finding_ncr(c.plan.parent, item, finding.id, command, _request(), db, auth)
    assert replayed == linked
    retired = ncr_audit_origin(linked.id, db, auth)
    assert retired is not None and retired.withdrawn_at is not None
    page = list_findings(c.plan.parent, item, db, auth)
    assert page.items[0].linked_ncr == linked and page.items[0].withdrawn_at


def test_finding_ncr_requires_both_modules_and_separates_auditor_and_quality(
    ncr_ready: tuple[Sample, NCRIntake],
) -> None:
    ((c, item, _), finding), command = ncr_ready
    db = c.plan.records.r.db
    with pytest.raises(HTTPException) as missing_ncr_authority:
        create_finding_ncr(
            c.plan.parent, item, finding.id, command, _request(), db, _authenticated(AUDITOR)
        )
    assert missing_ncr_authority.value.status_code == 403
    auth = _authenticated(MANAGER)
    linked = create_finding_ncr(c.plan.parent, item, finding.id, command, _request(), db, auth)
    with pytest.raises(HTTPException) as foreign:
        ncr_audit_origin(linked.id, db, _authenticated(MANAGER, TENANT_B))
    assert foreign.value.status_code == 404
    with pytest.raises(HTTPException) as conflict:
        create_finding_ncr(
            c.plan.parent,
            item,
            finding.id,
            command.model_copy(update={"description": "Different disclosure"}),
            _request(),
            db,
            auth,
        )
    assert conflict.value.status_code == 409
    # The NCR is available to its readers. Its audit origin needs audit and document access.
    _grant(db, REVIEWER, "ncr.read")
    set_request_context(db, user_id=OWNER, tenant_id=TENANT_A)
    grant_id = db.scalar(
        text("""
SELECT id FROM qms_access_grants WHERE capability='documents.read' AND user_id=:user
 AND unit_id=:unit AND status='active'
"""),
        {"user": REVIEWER, "unit": UNIT_A},
    )
    assert grant_id is not None
    revoke_grant(db, _actor(OWNER, "owner"), uuid4(), grant_id)
    ncr_reader = _authenticated(REVIEWER)
    assert get_ncr(db, ncr_reader, linked.id).id == linked.id
    assert ncr_audit_origin(linked.id, db, ncr_reader) is None
    with pytest.raises(HTTPException):
        create_finding_ncr(
            c.plan.parent,
            item,
            finding.id,
            command,
            _request(),
            db,
            _authenticated(MANAGER, TENANT_B),
        )


def test_finding_ncr_denies_withdrawn_and_ineligible_findings_and_processes(
    ncr_ready: tuple[Sample, NCRIntake],
) -> None:
    (work, nonconformity), command = ncr_ready
    c, item, _ = work
    db = c.plan.records.r.db
    auth = _authenticated(MANAGER)
    for capability in ("processes.read", "processes.manage"):
        _grant(db, MANAGER, capability, UNIT_A_OTHER)
    set_request_context(db, user_id=MANAGER, tenant_id=TENANT_A)
    process = create_process(
        db,
        _actor(MANAGER, "member"),
        uuid4(),
        ProcessInput(unit_id=UNIT_A_OTHER, code=f"WRONG-{uuid4().hex[:8]}", name="Other unit"),
    )
    with pytest.raises(HTTPException) as wrong_process:
        create_finding_ncr(
            c.plan.parent,
            item,
            nonconformity.id,
            command.model_copy(update={"process_id": process.id}),
            _request(),
            db,
            auth,
        )
    assert wrong_process.value.status_code == 409
    observation = _save(
        (
            work,
            nonconformity.model_copy(
                update={
                    "id": uuid4(),
                    "classification": "observation",
                }
            ),
        )
    )
    with pytest.raises(HTTPException) as wrong_classification:
        create_finding_ncr(c.plan.parent, item, observation.id, command, _request(), db, auth)
    assert wrong_classification.value.status_code == 409
    withdraw_finding(
        c.plan.parent,
        item,
        nonconformity.id,
        Withdrawal(reason="Retract mistaken finding."),
        _request(),
        db,
        _authenticated(AUDITOR),
    )
    with pytest.raises(HTTPException) as withdrawn:
        create_finding_ncr(c.plan.parent, item, nonconformity.id, command, _request(), db, auth)
    assert withdrawn.value.status_code == 409


def test_finding_ncr_can_follow_existing_corrective_action_workflow(
    ncr_ready: tuple[Sample, NCRIntake],
) -> None:
    ((c, item, _), finding), command = ncr_ready
    db = c.plan.records.r.db
    auth = _authenticated(MANAGER)
    for capability in ("capa.read", "capa.manage"):
        _grant(db, MANAGER, capability)
    linked = create_finding_ncr(c.plan.parent, item, finding.id, command, _request(), db, auth)
    action = capa.create_capa(
        _request(),
        capa.CAPAInput(
            unit_id=UNIT_A,
            process_id=command.process_id,
            code=f"CAPA-AUDIT-{uuid4().hex[:8]}",
            name="Restore receiving verification",
            source_type="ncr",
            source_ncr_id=linked.id,
            problem_statement="Receiving dispositions require consistent verification.",
        ),
        db,
        auth,
    )
    assert action.source_ncr_id == linked.id and action.source_code == linked.code
    assert action.state == "draft"
    origin = ncr_audit_origin(linked.id, db, auth)
    assert origin is not None and origin.finding_id == finding.id


def test_finding_ncr_rolls_back_draft_when_audit_event_fails(
    ncr_ready: tuple[Sample, NCRIntake],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ((c, item, _), finding), command = ncr_ready
    db = c.plan.records.r.db

    def fail(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("synthetic audit ledger failure")

    monkeypatch.setattr(audit_service, "record_internal_audit", fail)
    with pytest.raises(RuntimeError, match="synthetic audit ledger failure"):
        create_finding_ncr(
            c.plan.parent,
            item,
            finding.id,
            command,
            _request(),
            db,
            _authenticated(MANAGER),
        )
    with _engine("PMC_TEST_ADMIN_DATABASE_URL").connect() as conn:
        assert (
            conn.scalar(
                text("SELECT count(*) FROM qms_nonconformities WHERE code=:code"),
                {"code": command.code},
            )
            == 0
        )
        assert (
            conn.scalar(
                text("SELECT count(*) FROM qms_audit_finding_ncrs WHERE finding_id=:id"),
                {"id": finding.id},
            )
            == 0
        )


def test_finding_ncr_http_checks_session_csrf_and_downgrade(
    ncr_ready: tuple[Sample, NCRIntake],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ((c, item, _), finding), command = ncr_ready

    def runtime_db() -> Iterator[Session]:
        with Session(_engine("PMC_TEST_RUNTIME_DATABASE_URL")) as db:
            yield db

    monkeypatch.setitem(app.dependency_overrides, get_db, runtime_db)
    token, csrf = _application_session(MANAGER, TENANT_A)
    url = f"/internal-audits/audits/{c.plan.parent}/execution/{item}/findings/{finding.id}/ncr"
    body = command.model_dump(mode="json")
    assert _client().post(url, json=body).status_code == 401
    with _client(token, csrf) as client:
        assert client.post(url, json=body).status_code == 403
        saved = client.post(url, json=body, headers={"X-CSRF-Token": csrf})
        assert saved.status_code == 201, saved.text
        assert saved.headers["Cache-Control"] == "private, no-store"
        origin = client.get(f"/nonconformities/{saved.json()['id']}/audit-origin")
        assert origin.status_code == 200 and origin.json()["finding_id"] == str(finding.id)
        assert origin.headers["Cache-Control"] == "private, no-store"
        refused = migrate("0081_audit_findings", "downgrade")
        assert refused.returncode != 0
        assert "cannot discard audit finding NCR links" in refused.stderr


def test_simultaneous_finding_intake_creates_one_ncr(ncr_ready: tuple[Sample, NCRIntake]) -> None:
    ((c, item, _), finding), initial = ncr_ready
    command = initial.model_copy(update={"code": "NCR-RACE"})
    barrier = Barrier(2, timeout=10)
    engine = _engine("PMC_TEST_RUNTIME_DATABASE_URL")

    def submit() -> LinkedNCR:
        with Session(engine) as db:
            barrier.wait()
            return create_finding_ncr(
                c.plan.parent,
                item,
                finding.id,
                command,
                _request(),
                db,
                _authenticated(MANAGER),
            )

    try:
        with ThreadPoolExecutor(max_workers=2) as threads:
            first, second = [threads.submit(submit) for _ in range(2)]
            persisted = first.result(timeout=20)
            assert persisted == second.result(timeout=20)
    finally:
        engine.dispose()
    with _engine("PMC_TEST_ADMIN_DATABASE_URL").connect() as conn:
        assert (
            conn.scalar(
                text("SELECT count(*) FROM qms_nonconformities WHERE code=:code"),
                {"code": command.code},
            )
            == 1
        )
        assert (
            conn.scalar(
                text("SELECT count(*) FROM qms_audit_finding_ncrs WHERE finding_id=:id"),
                {"id": finding.id},
            )
            == 1
        )
        assert (
            conn.scalar(
                text("SELECT count(*) FROM audit_events WHERE new_values->>'finding_ncr_id'=:id"),
                {"id": str(persisted.id)},
            )
            == 1
        )
