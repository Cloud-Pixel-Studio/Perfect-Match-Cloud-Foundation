"""Report submission, traceability and independent closure with PostgreSQL."""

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
from test_internal_audit_findings_integrity import Sample, _save
from test_internal_audit_findings_integrity import ncr_ready as ncr_ready
from test_internal_audit_findings_integrity import sample as sample
from test_internal_audit_independence_integrity import plan as plan
from test_internal_audit_integrity import (
    AUDITOR,
    MANAGER,
    REVIEWER,
    TENANT_A,
    TENANT_B,
    _authenticated,
    _engine,
    _request,
)
from test_internal_audit_integrity import planning_records as planning_records
from test_internal_audit_integrity import seed_identity as seed_identity
from test_internal_audit_readiness_integrity import prepared as prepared
from test_tenant_isolation import _application_session, _client
from test_tenant_suspension_integrity import migrate

from pmc_api import audit_service
from pmc_api.database import get_db, set_request_context
from pmc_api.internal_audit_execution import list_execution
from pmc_api.internal_audit_findings import (
    NCRIntake,
    Withdrawal,
    create_finding_ncr,
    withdraw_finding,
)
from pmc_api.internal_audit_reporting import (
    ReportInput,
    ReportResult,
    ReviewInput,
    get_report_version,
    get_report_workspace,
    review_report,
    submit_report,
)
from pmc_api.main import app

pytestmark = [
    pytest.mark.internal_audit_integrity,
    pytest.mark.skipif(
        "PMC_TEST_RUNTIME_DATABASE_URL" not in os.environ, reason="disposable PostgreSQL required"
    ),
]


def _draft(work: Running, **updates: str) -> ReportInput:
    case, _, _ = work
    preview = get_report_workspace(
        case.plan.parent, case.plan.records.r.db, _authenticated(AUDITOR)
    )
    assert preview.preview_digest is not None and preview.can_submit
    return ReportInput(
        id=uuid4(),
        expected_audit_version=preview.audit_version,
        snapshot_digest=preview.preview_digest,
        conclusion=updates.get("conclusion", "Receiving control was sampled."),
        follow_up=updates.get(
            "follow_up", "Quality will track the receiving issue in the NCR register."
        ),
    )


def _submit(work: Running, draft: ReportInput, actor: UUID = AUDITOR) -> ReportResult:
    case, _, _ = work
    return submit_report(
        case.plan.parent, draft, _request(), case.plan.records.r.db, _authenticated(actor)
    )


def _review(
    work: Running,
    report: ReportResult,
    decision: str,
    actor: UUID = REVIEWER,
) -> ReportResult:
    case, _, _ = work
    return review_report(
        case.plan.parent,
        report.report.id,
        ReviewInput.model_validate(
            {
                "expected_audit_version": report.audit.row_version,
                "decision": decision,
                "reason": "Checked the execution evidence and exceptions.",
            }
        ),
        _request(),
        case.plan.records.r.db,
        _authenticated(actor),
    )


def test_report_freezes_exact_evidence_and_independent_reviewer_closes(sample: Sample) -> None:
    work, finding_body = sample
    c, item, _ = work
    db = c.plan.records.r.db
    finding = _save(sample)
    draft = _draft(work)
    report = _submit(work, draft)
    assert report.audit.state == "reporting" and report.audit.actual_end
    assert report.report.report_version == 1 and report.report.author_id == AUDITOR
    assert report.report.snapshot.activities[0].file_sha256 == "a" * 64
    assert report.report.snapshot.activities[0].result_id == finding_body.source_result_id
    assert report.report.snapshot.findings[0].id == finding.id
    assert _submit(work, draft) == report
    with pytest.raises(HTTPException) as mutation:
        withdraw_finding(
            c.plan.parent,
            item,
            finding.id,
            Withdrawal(reason="Change during review"),
            _request(),
            db,
            _authenticated(AUDITOR),
        )
    assert mutation.value.status_code == 409
    page = list_execution(c.plan.parent, db, _authenticated(AUDITOR))
    assert page.items[0].latest and not page.items[0].can_record
    closed = _review(work, report, "approve")
    assert closed.audit.state == "completed" and closed.audit.completed_by_user_id == REVIEWER
    assert (
        closed.audit.conclusion == draft.conclusion
        and closed.audit.actual_end == report.audit.actual_end
    )
    assert closed.report.review and closed.report.review.decision == "approve"
    assert _review(work, report, "approve") == closed
    with _engine("PMC_TEST_ADMIN_DATABASE_URL").connect() as conn:
        rows = conn.execute(
            text("""
SELECT actor_user_id,new_values FROM audit_events
WHERE new_values->>'report_id'=:id ORDER BY (new_values->>'row_version')::integer
"""),
            {"id": str(draft.id)},
        ).all()
    assert [actor for actor, _ in rows] == [AUDITOR, REVIEWER]
    assert all(
        row["report_snapshot_digest"] == draft.snapshot_digest and "conclusion" not in row
        for _, row in rows
    )


def test_return_preserves_report_and_allows_new_version(sample: Sample) -> None:
    work, _ = sample
    c, _, _ = work
    db = c.plan.records.r.db
    _save(sample)
    first = _submit(work, _draft(work))
    returned = _review(work, first, "return")
    assert returned.audit.state == "in_progress" and returned.audit.actual_end is None
    assert returned.report.review and returned.report.review.decision == "return"
    first_body = first.report.snapshot.activities[0]
    resumed = (c, work[1], returned.audit.row_version)
    second_result = _record(resumed, _body(resumed, expected_result_version=1))
    draft = _draft(resumed, conclusion="The revised audit verifies receiving control.")
    next_report = _submit(resumed, draft)
    assert next_report.report.report_version == 2
    assert next_report.report.snapshot.activities[0].result_id == second_result.id
    assert next_report.report.snapshot.findings[0].source_result_id == first_body.result_id
    old = get_report_version(c.plan.parent, first.report.id, db, _authenticated(REVIEWER))
    assert old == returned.report
    assert _review(resumed, next_report, "approve").audit.state == "completed"


def test_report_blocks_missing_results_stale_evidence_and_unaddressed_exceptions(
    running: Running,
) -> None:
    with pytest.raises(HTTPException) as pending:
        _submit(running, _draft(running))
    assert pending.value.status_code == 409
    first = _record(running, _body(running))
    stale = _draft(running)
    _record(
        running,
        _body(
            running,
            expected_result_version=first.result_version,
            outcome="not_performed",
            document_revision_id=None,
        ),
    )
    with pytest.raises(HTTPException) as changed:
        _submit(running, stale)
    assert changed.value.status_code == 409
    with pytest.raises(HTTPException) as missing_followup:
        _submit(running, _draft(running, follow_up=""))
    assert missing_followup.value.status_code == 409
    report = _submit(running, _draft(running))
    assert report.report.snapshot.activities[0].outcome == "not_performed"


def test_report_permission_segregation_and_scope(running: Running) -> None:
    c, _, _ = running
    db = c.plan.records.r.db
    _record(running, _body(running))
    draft = _draft(running)
    with pytest.raises(HTTPException) as denied:
        _submit(running, draft, REVIEWER)
    assert denied.value.status_code == 403
    with pytest.raises(HTTPException) as foreign:
        get_report_workspace(c.plan.parent, db, _authenticated(MANAGER, TENANT_B))
    assert foreign.value.status_code == 404
    with pytest.raises(HTTPException) as lacks_document_access:
        get_report_workspace(c.plan.parent, db, _authenticated(MANAGER))
    assert lacks_document_access.value.status_code == 403
    report = _submit(running, draft)
    with pytest.raises(HTTPException) as self_review:
        _review(running, report, "approve", AUDITOR)
    assert self_review.value.status_code == 403
    set_request_context(db, user_id=REVIEWER, tenant_id=TENANT_A)
    with pytest.raises(DBAPIError):
        db.execute(
            text(
                "UPDATE qms_internal_audits SET state='completed',row_version=row_version+1"
                " WHERE id=:id"
            ),
            {"id": c.plan.parent},
        )
    db.rollback()
    assert _review(running, report, "approve").report.review is not None


def test_report_rollback_and_retry_are_atomic(
    running: Running, monkeypatch: pytest.MonkeyPatch
) -> None:
    c, _, _ = running
    db = c.plan.records.r.db
    _record(running, _body(running))
    draft = _draft(running)

    def fail(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("synthetic report ledger failure")

    with monkeypatch.context() as patch:
        patch.setattr(audit_service, "record_internal_audit", fail)
        with pytest.raises(RuntimeError, match="synthetic report ledger failure"):
            _submit(running, draft)
    workspace = get_report_workspace(c.plan.parent, db, _authenticated(AUDITOR))
    assert workspace.report is None and workspace.audit_version == draft.expected_audit_version
    report = _submit(running, draft)
    with monkeypatch.context() as patch:
        patch.setattr(audit_service, "record_internal_audit", fail)
        with pytest.raises(RuntimeError, match="synthetic report ledger failure"):
            _review(running, report, "approve")
    workspace = get_report_workspace(c.plan.parent, db, _authenticated(REVIEWER))
    assert workspace.can_review and workspace.report == report.report


def test_report_same_submission_from_two_requests_is_single(running: Running) -> None:
    c, _, _ = running
    _record(running, _body(running))
    draft = _draft(running)
    c.plan.records.r.db.rollback()
    engine = _engine("PMC_TEST_RUNTIME_DATABASE_URL")
    barrier = Barrier(2, timeout=10)

    def submit() -> ReportResult:
        with Session(engine) as db:
            barrier.wait()
            return submit_report(c.plan.parent, draft, _request(), db, _authenticated(AUDITOR))

    try:
        with ThreadPoolExecutor(max_workers=2) as threads:
            first, second = [threads.submit(submit) for _ in range(2)]
            assert first.result(timeout=20) == second.result(timeout=20)
    finally:
        engine.dispose()


def test_report_http_session_csrf_and_downgrade(
    running: Running, monkeypatch: pytest.MonkeyPatch
) -> None:
    c, _, _ = running
    _record(running, _body(running))
    command = _draft(running).model_dump(mode="json")
    c.plan.records.r.db.rollback()

    def runtime_db() -> Iterator[Session]:
        with Session(_engine("PMC_TEST_RUNTIME_DATABASE_URL")) as db:
            yield db

    monkeypatch.setitem(app.dependency_overrides, get_db, runtime_db)
    url = f"/internal-audits/audits/{c.plan.parent}/report"
    token, csrf = _application_session(AUDITOR, TENANT_A)
    assert _client().post(url, json=command).status_code == 401
    with _client(token, csrf) as client:
        assert client.post(url, json=command).status_code == 403
        saved = client.post(url, json=command, headers={"X-CSRF-Token": csrf})
        assert saved.status_code == 201, saved.text
        assert saved.headers["Cache-Control"] == "private, no-store"
        assert client.get(url).json()["report"]["id"] == str(command["id"])
    refused = migrate("0082_audit_finding_ncr", "downgrade")
    assert refused.returncode != 0 and "cannot discard audit report history" in refused.stderr


def test_quality_continues_ncr_intake_after_audit_closure(
    ncr_ready: tuple[Sample, NCRIntake],
) -> None:
    (work, finding), command = ncr_ready
    c, item, _ = work
    db = c.plan.records.r.db
    report = _submit(work, _draft(work))
    closed = _review(work, report, "approve")
    linked = create_finding_ncr(
        c.plan.parent, item, finding.id, command, _request(), db, _authenticated(MANAGER)
    )
    assert linked.state == "draft"
    preserved = get_report_version(c.plan.parent, report.report.id, db, _authenticated(REVIEWER))
    assert preserved == closed.report
