# ruff: noqa: E501
"""Document command authority and locking against disposable SQL only.

AV and object storage use memory. Sessions, CSRF, HTTP, RLS and ledger are real.
The shared fixture intentionally requires the pmcloud_tenant_suspension test DB.
"""

from __future__ import annotations

import hashlib
import os
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event
from typing import Any, BinaryIO
from uuid import UUID, uuid4

import pytest
from sqlalchemy import event, text
from sqlalchemy.exc import DBAPIError
from test_tenant_suspension_integrity import B_SITE, SITE, USERS, A, B, Boundary, context, sqlstate
from test_tenant_suspension_integrity import boundary as boundary

from pmc_api import audit_service, documents
from pmc_api.antivirus import ScanVerdict

pytestmark = [
    pytest.mark.document_review_integrity,
    pytest.mark.skipif(
        "PMC_TEST_RUNTIME_DATABASE_URL" not in os.environ,
        reason="requires the dedicated disposable document command harness",
    ),
]
PDF = b"%PDF-1.7\nSynthetic document command fixture.\n%%EOF\n"


class MemoryStorage:
    def __init__(self) -> None:
        self.objects: dict[tuple[str, str], bytes] = {}

    def create_bucket(self, bucket: str) -> None:
        pass

    def put_object(self, bucket: str, key: str, body: BinaryIO) -> None:
        self.objects[bucket, key] = body.read()

    def get_object(self, bucket: str, key: str) -> bytes:
        return self.objects[bucket, key]

    def delete_object(self, bucket: str, key: str) -> None:
        del self.objects[bucket, key]


def grant(case: Boundary, role: str, *capabilities: str) -> None:
    for capability in capabilities:
        case.call(
            "POST",
            "/qms-access/grants",
            {"user_id": str(USERS[role]), "unit_id": str(SITE), "capability": capability},
            expected=201,
        )


def import_payload(case: Boundary, *codes: str) -> dict[str, Any]:
    return {
        "batch_id": str(uuid4()),
        "unit_id": str(SITE),
        "source_system": "Synthetic legacy QMS",
        "rows": [
            {
                "process_id": case.process,
                "code": code,
                "title": f"Synthetic {code}",
                "document_type": "procedure",
                "source_id": f"LEGACY-{code}",
                "source_revision": "2024-REV-B",
                "source_process": "Legacy receiving",
            }
            for code in codes
        ],
    }


def test_document_import_replays_receipt_and_preserves_draft_provenance(boundary: Boundary) -> None:
    case = boundary
    grant(case, "member", "projects.manage", "documents.author")
    body = import_payload(case, "MIG-1", "MIG-2")
    base = "/documents/import-batches"
    receipt = case.call("POST", base, body, role="member", expected=201)
    assert case.call("POST", base, body, role="member") == receipt
    path = f"{base}/{body['batch_id']}?unit_id={SITE}"
    assert case.call("GET", path, role="member") == receipt
    assert [item["ordinal"] for item in receipt["entries"]] == [1, 2]
    for item in receipt["entries"]:
        assert item["source_revision"] == "2024-REV-B"
        revisions = case.call("GET", f"/documents/{item['document_id']}/revisions", role="member")
        assert len(revisions) == 1 and revisions[0]["id"] == item["revision_id"]
        assert revisions[0]["status"] == "draft" and revisions[0]["file_state"] == "missing"
        assert revisions[0]["approved_by_user_id"] is None
        assert revisions[0]["prepared_by_user_id"] == str(USERS["member"])
    body["rows"][0]["title"] = "Different content"
    case.call("POST", base, body, role="member", expected=409)
    with case.admin.connect() as db:
        assert db.scalar(text("SELECT count(*) FROM qms_document_import_entries")) == 2
        assert (
            db.scalar(
                text(
                    "SELECT count(*) FROM audit_events WHERE action IN ('document.created','revision.created')"
                )
            )
            == 4
        )


def test_document_import_conflict_rolls_back_all_rows_and_audit_events(boundary: Boundary) -> None:
    case = boundary
    grant(case, "member", "projects.manage", "documents.author")
    base = "/documents/import-batches"
    case.call("POST", base, import_payload(case, "OCCUPIED"), role="member", expected=201)
    batch = import_payload(case, "SHOULD-ROLL-BACK", "occupied")
    case.call("POST", base, batch, role="member", expected=409)
    case.call("GET", f"{base}/{batch['batch_id']}?unit_id={SITE}", role="member", expected=404)
    duplicate_source = import_payload(case, "NEW-CODE")
    duplicate_source["rows"][0]["source_id"] = "LEGACY-OCCUPIED"
    case.call("POST", base, duplicate_source, role="member", expected=409)
    with case.admin.connect() as db:
        assert db.scalars(text("SELECT code FROM qms_documents")).all() == ["OCCUPIED"]
        assert db.scalar(text("SELECT count(*) FROM qms_document_import_entries")) == 1
        assert (
            db.scalar(
                text(
                    "SELECT count(*) FROM audit_events WHERE action IN ('document.created','revision.created')"
                )
            )
            == 2
        )


def test_document_import_requires_authority_and_keeps_receipts_private(boundary: Boundary) -> None:
    case = boundary
    base = "/documents/import-batches"
    body = import_payload(case, "SYNTH-PRIVATE")
    grant(case, "member", "documents.author")
    case.call("POST", base, body, role="member", expected=403)
    grant(case, "member", "projects.manage")
    foreign = {**body, "unit_id": str(B_SITE)}
    case.call("POST", base, foreign, role="member", expected=403)
    case.call("POST", base, body, role="member", expected=201)
    other_actor = str(USERS["admin"])
    grant(case, "admin", "projects.manage", "documents.author", "processes.read")
    case.call("GET", f"{base}/{body['batch_id']}?unit_id={SITE}", role="admin", expected=404)
    with case.runtime.connect() as db:
        context(db, UUID(other_actor), A)
        assert db.scalar(text("SELECT count(*) FROM qms_document_import_entries")) == 0
        context(db, USERS["member"], B)
        assert db.scalar(text("SELECT count(*) FROM qms_document_import_entries")) == 0
    with pytest.raises(DBAPIError) as denied, case.runtime.begin() as db:
        context(db, USERS["member"], A)
        assert db.scalar(text("SELECT count(*) FROM qms_document_import_entries")) == 1
        db.execute(text("UPDATE qms_document_import_entries SET source_id='ALTERED'"))
    assert sqlstate(denied.value) == "42501"
    assert (
        case.call("GET", f"{base}/{body['batch_id']}?unit_id={SITE}", role="member")["entries"][0][
            "source_id"
        ]
        == "LEGACY-SYNTH-PRIVATE"
    )


def test_document_import_conflict_in_hidden_unit_preserves_existing_records(
    boundary: Boundary,
) -> None:
    case = boundary
    other_unit = case.call(
        "POST",
        "/organization/units",
        {"unit_type": "site", "code": "OTHER", "name": "Synthetic separate site"},
        expected=201,
    )["id"]
    for capability in ("processes.read", "processes.manage", "documents.author"):
        case.call(
            "POST",
            "/qms-access/grants",
            {"user_id": str(USERS["admin"]), "unit_id": other_unit, "capability": capability},
            expected=201,
        )
    other_process = case.call(
        "POST",
        "/processes",
        {"unit_id": other_unit, "code": "OTHER", "name": "Synthetic separate process"},
        role="admin",
        expected=201,
    )["id"]
    case.call(
        "POST",
        "/documents",
        {
            "unit_id": other_unit,
            "process_id": other_process,
            "code": "OCCUPIED-OTHER",
            "title": "Synthetic separate procedure",
            "document_type": "procedure",
        },
        role="admin",
        expected=201,
    )
    grant(case, "member", "projects.manage", "documents.author")
    case.call("GET", f"/documents?unit_id={other_unit}", role="member", expected=403)
    base = "/documents/import-batches"
    batch = import_payload(case, "SHOULD-ROLL-BACK", "occupied-other")
    assert case.call("POST", base, batch, role="member", expected=409) == {
        "detail": "import conflicts with the destination or source provenance"
    }
    case.call("GET", f"{base}/{batch['batch_id']}?unit_id={SITE}", role="member", expected=404)
    with case.admin.connect() as db:
        assert db.scalars(text("SELECT code FROM qms_documents")).all() == ["OCCUPIED-OTHER"]
        assert db.scalar(text("SELECT count(*) FROM qms_document_import_entries")) == 0
        assert (
            db.scalar(
                text(
                    "SELECT count(*) FROM audit_events WHERE action IN ('document.created','revision.created')"
                )
            )
            == 1
        )


def test_import_attachment_status_preserves_receipt_and_private_file(
    boundary: Boundary, monkeypatch: pytest.MonkeyPatch
) -> None:
    case = boundary
    grant(case, "member", "projects.manage", "documents.author")
    grant(case, "admin", "projects.manage", "documents.author", "processes.read")
    storage = MemoryStorage()
    monkeypatch.setattr(documents, "get_object_storage", lambda: storage)
    monkeypatch.setattr(documents, "scan", lambda _payload: ScanVerdict.CLEAN)
    request = import_payload(case, "PDF-ATTACH")
    base = "/documents/import-batches"
    receipt = case.call("POST", base, request, role="member", expected=201)
    entry = receipt["entries"][0]
    status_path = f"{base}/{request['batch_id']}/files?unit_id={SITE}"
    result = case.clients["member"].get(status_path)
    assert result.headers["Cache-Control"] == "private, no-store"
    missing = result.json()["files"][0]
    assert missing == {
        "ordinal": 1,
        "revision_id": entry["revision_id"],
        "code": "PDF-ATTACH",
        "title": "Synthetic PDF-ATTACH",
        "file_state": "missing",
        "can_attach": True,
        "sha256": None,
        "size": None,
    }
    assert case.clients["admin"].get(status_path).status_code == 404
    case.call(
        "GET", f"{base}/{request['batch_id']}/files?unit_id={B_SITE}", role="member", expected=403
    )
    file_path = f"/documents/{entry['document_id']}/revisions/{entry['revision_id']}/file"
    headers = {"Content-Type": "application/pdf"}
    client = case.clients["member"]
    assert client.put(file_path, content=PDF, headers=headers).status_code == 202
    assert client.put(file_path, content=PDF, headers=headers).status_code == 409
    after = client.get(status_path).json()["files"][0]
    assert after == {
        **missing,
        "file_state": "clean",
        "can_attach": False,
        "sha256": hashlib.sha256(PDF).hexdigest(),
        "size": len(PDF),
    }
    assert case.call("POST", base, request, role="member") == receipt
    assert list(storage.objects.values()) == [PDF]
    revision = case.call("GET", f"/documents/{entry['document_id']}/revisions", role="member")[0]
    assert revision["status"] == "draft" and revision["approved_by_user_id"] is None


def review_payload(case: Boundary, code: str) -> tuple[dict[str, Any], dict[str, Any]]:
    grant(
        case, "member", "projects.manage", "documents.author", "projects.read", "documents.review"
    )
    grant(case, "admin", "projects.read", "documents.review")
    body = import_payload(case, code)
    receipt = case.call("POST", "/documents/import-batches", body, role="member", expected=201)
    source = body["rows"][0]
    return {
        "id": str(uuid4()),
        "unit_id": str(SITE),
        "batch_id": body["batch_id"],
        "manifest_sha256": "a" * 64,
        "entries": [
            {
                "source_system": body["source_system"],
                "source_id": source["source_id"],
                "source_revision": source["source_revision"],
                "source_process": source["source_process"],
                "document_code": code,
                "title": source["title"],
                "pdf_sha256": None,
                "pdf_size": None,
            }
        ],
    }, receipt["entries"][0]


def test_import_review_preserves_independent_decision_and_audit(boundary: Boundary) -> None:
    case = boundary
    payload, entry = review_payload(case, "MANIFEST-REVIEW")
    base = "/documents/import-reviews"
    path = f"{base}/{payload['id']}"
    decision = {"status": "accepted", "reason": "Cross-checked the synthetic source manifest."}
    stale = {**payload, "entries": [{**payload["entries"][0], "source_revision": "OTHER"}]}
    case.call("POST", base, stale, role="member", expected=409)
    case.call("POST", base, payload, role="admin", expected=403)
    before = case.call("POST", base, payload, role="member", expected=201)
    assert before["status"] == "submitted" and not before["can_decide"]
    assert before["entries"][0]["revision_id"] == entry["revision_id"]
    assert case.call("POST", base, payload, role="member") == before
    case.call("POST", base, {**payload, "manifest_sha256": "b" * 64}, role="member", expected=409)
    case.call("POST", base, {**payload, "id": str(uuid4())}, role="member", expected=409)
    pending = case.call("GET", f"{base}?unit_id={SITE}", role="admin")
    assert pending["can_review"] is True and [row["id"] for row in pending["items"]] == [
        payload["id"]
    ]
    assert case.call("GET", f"{path}?unit_id={SITE}", role="admin")["can_decide"]
    case.call("GET", f"{path}?unit_id={B_SITE}", role="admin", expected=403)
    case.call("GET", f"{path}?unit_id={SITE}", role="auditor", expected=403)
    with case.runtime.connect() as db:
        context(db, USERS["owner"], B)
        assert db.scalar(text("SELECT count(*) FROM qms_document_import_reviews")) == 0
    private_receipt = f"/documents/import-batches/{payload['batch_id']}?unit_id={SITE}"
    grant(case, "admin", "projects.manage", "processes.read", "documents.author")
    case.call("GET", private_receipt, role="admin", expected=404)
    response = case.clients["admin"].get(f"{path}?unit_id={SITE}")
    assert response.headers["Cache-Control"] == "private, no-store"
    assert response.headers["X-Tenant-ID"] == str(A)
    case.call("POST", f"{path}/decision?unit_id={SITE}", decision, role="member", expected=403)
    with case.runtime.begin() as db:
        context(db, USERS["member"], A)
        assert (
            db.execute(
                text("UPDATE qms_document_import_reviews SET status='accepted' RETURNING id")
            ).all()
            == []
        )
    accepted = case.call("POST", f"{path}/decision?unit_id={SITE}", decision, role="admin")
    assert accepted["status"] == "accepted" and accepted["reviewer_user_id"] == str(USERS["admin"])
    assert case.call("POST", f"{path}/decision?unit_id={SITE}", decision, role="admin") == accepted
    case.call(
        "POST",
        f"{path}/decision?unit_id={SITE}",
        {**decision, "status": "returned"},
        role="admin",
        expected=409,
    )
    case.call("POST", base, {**payload, "id": str(uuid4())}, role="member", expected=409)
    actual = case.call("GET", f"/documents/{entry['document_id']}/revisions", role="member")[0]
    assert actual["status"] == "draft" and actual["approved_by_user_id"] is None
    with case.admin.connect() as db:
        events = db.execute(
            text("""
            SELECT action,actor_user_id FROM audit_events
            WHERE resource_id=:id AND action LIKE 'document_import.%' ORDER BY action
            """),
            {"id": UUID(payload["id"])},
        ).all()
        assert [(row.action, row.actor_user_id) for row in events] == [
            ("document_import.accepted", USERS["admin"]),
            ("document_import.submitted", USERS["member"]),
        ]


def test_import_review_returns_changed_batch_for_reconciliation(
    boundary: Boundary, monkeypatch: pytest.MonkeyPatch
) -> None:
    case = boundary
    payload, entry = review_payload(case, "CHANGED-SNAPSHOT")
    base = "/documents/import-reviews"
    decision_path = f"{base}/{payload['id']}/decision?unit_id={SITE}"
    case.call("POST", base, payload, role="member", expected=201)
    storage = MemoryStorage()
    monkeypatch.setattr(documents, "get_object_storage", lambda: storage)
    monkeypatch.setattr(documents, "scan", lambda _payload: ScanVerdict.CLEAN)
    response = case.clients["member"].put(
        f"/documents/{entry['document_id']}/revisions/{entry['revision_id']}/file",
        content=PDF,
        headers={"Content-Type": "application/pdf"},
    )
    assert response.status_code == 202
    case.call(
        "POST",
        decision_path,
        {"status": "accepted", "reason": "Unchanged"},
        role="admin",
        expected=409,
    )
    returned = case.call(
        "POST",
        decision_path,
        {"status": "returned", "reason": "PDF added after submission"},
        role="admin",
    )
    assert returned["status"] == "returned"
    revised = {
        **payload,
        "id": str(uuid4()),
        "manifest_sha256": "b" * 64,
        "entries": [
            {
                **payload["entries"][0],
                "pdf_sha256": hashlib.sha256(PDF).hexdigest(),
                "pdf_size": len(PDF),
            }
        ],
    }
    submitted = case.call("POST", base, revised, role="member", expected=201)
    assert submitted["entries"][0]["pdf_size"] == len(PDF)
    after = case.call(
        "POST",
        f"{base}/{revised['id']}/decision?unit_id={SITE}",
        {"status": "accepted", "reason": "Verified the revised PDF manifest"},
        role="admin",
    )
    assert after["status"] == "accepted"


def test_parallel_retries_write_one_import_batch(boundary: Boundary) -> None:
    case = boundary
    grant(case, "member", "projects.manage", "documents.author")
    body = import_payload(case, "CONCURRENT-IMPORT")
    barrier = Barrier(2)

    def send() -> tuple[int, dict[str, Any]]:
        barrier.wait(timeout=5)
        response = case.clients["member"].post("/documents/import-batches", json=body)
        return response.status_code, dict(response.json())

    with ThreadPoolExecutor(max_workers=2) as pool:
        pending = [pool.submit(send), pool.submit(send)]
        results = [future.result(timeout=20) for future in pending]
    assert sorted(result[0] for result in results) == [200, 201]
    assert results[0][1] == results[1][1]


def test_competing_import_review_decisions_record_one_result(boundary: Boundary) -> None:
    case = boundary
    payload, _ = review_payload(case, "REVIEW-RACE")
    base = "/documents/import-reviews"
    case.call("POST", base, payload, role="member", expected=201)
    path = f"{base}/{payload['id']}/decision?unit_id={SITE}"
    barrier = Barrier(2)

    def send(status: str) -> int:
        barrier.wait(timeout=5)
        response = case.clients["admin"].post(
            path, json={"status": status, "reason": "Synthetic review"}
        )
        return int(response.status_code)

    with ThreadPoolExecutor(max_workers=2) as pool:
        accepted = pool.submit(send, "accepted")
        returned = pool.submit(send, "returned")
        assert sorted([accepted.result(timeout=10), returned.result(timeout=10)]) == [200, 409]
    with case.admin.connect() as db:
        assert (
            db.scalar(
                text(
                    "SELECT count(*) FROM audit_events WHERE action IN ('document_import.accepted','document_import.returned')"
                )
            )
            == 1
        )


def evidence_target(case: Boundary, count: int) -> tuple[str, list[dict[str, Any]]]:
    grant(
        case,
        "member",
        "controls.manage",
        "controls.read",
        "control_instances.manage",
        "control_instances.read",
    )
    control = case.call(
        "POST",
        "/controls",
        {
            "unit_id": str(SITE),
            "process_id": case.process,
            "code": "MIGRATION-EVIDENCE",
            "name": "Synthetic receiving control",
            "objective": "Check evidence provenance",
        },
        role="member",
        expected=201,
    )
    for index in range(count):
        case.call(
            "POST",
            f"/controls/{control['id']}/evidence-requirements",
            {"name": f"Synthetic evidence {index}", "sequence": index + 1},
            role="member",
            expected=201,
        )
    case.call(
        "POST",
        f"/controls/{control['id']}/activate",
        {"expected_version": control["row_version"]},
        role="member",
    )
    instance = case.call(
        "POST",
        f"/control-instances?unit_id={SITE}&process_id={case.process}",
        {"control_id": control["id"], "code": "MIG-IMP", "name": "Synthetic implementation"},
        role="member",
        expected=201,
    )
    return instance["id"], case.call(
        "GET", f"/control-instance-evidence?instance_id={instance['id']}", role="member"
    )


def evidence_batch(instance_id: str, rows: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "batch_id": str(uuid4()),
        "unit_id": str(SITE),
        "control_instance_id": instance_id,
        "source_system": "Synthetic historical QMS",
        "rows": [
            {
                "evidence_id": row["id"],
                "source_id": f"LEGACY-{row['sequence']}",
                "source_control": "Receiving 2024",
                "evidence_summary": "Synthetic legacy summary",
            }
            for row in rows
        ],
    }


def test_evidence_import_is_idempotent_and_requires_independent_review(boundary: Boundary) -> None:
    case = boundary
    instance, rows = evidence_target(case, 1)
    base = "/control-instance-evidence/import-batches"
    draft = evidence_batch(instance, rows)
    case.call("POST", base, draft, role="member", expected=403)
    grant(case, "member", "projects.manage", "evidence.review")
    grant(case, "admin", "projects.manage", "control_instances.manage", "evidence.review")
    result = case.call("POST", base, draft, role="member", expected=201)
    assert result["entries"][0]["evidence_id"] == rows[0]["id"]
    route = f"{base}/{draft['batch_id']}?unit_id={SITE}"
    response = case.clients["member"].get(route)
    assert response.headers["Cache-Control"] == "private, no-store" and response.json() == result
    assert case.call("POST", base, draft, role="member") == result
    case.call("GET", route, role="admin", expected=404)
    case.call("POST", base, {**draft, "unit_id": str(B_SITE)}, role="member", expected=403)
    case.call(
        "POST", base, {**draft, "source_system": "A different source"}, role="member", expected=409
    )
    updated = case.call("GET", f"/control-instance-evidence?instance_id={instance}", role="member")[
        0
    ]
    assert updated["status"] == "draft" and updated["row_version"] == 2
    assert updated["submitted_by_user_id"] is None and updated["reviewed_by_user_id"] is None
    assert updated["evidence_summary"] == "Synthetic legacy summary"
    endpoint = f"/control-instance-evidence/{rows[0]['id']}"
    case.call("POST", endpoint + "/submit", {"expected_version": 2}, role="member")
    decision = {
        "expected_version": 3,
        "target_status": "accepted",
        "decision": "Synthetic independent decision",
    }
    case.call("POST", endpoint + "/review", decision, role="member", expected=403)
    accepted = case.call("POST", endpoint + "/review", decision, role="admin")
    assert accepted["reviewed_by_user_id"] == str(USERS["admin"])
    assert case.call("GET", route, role="member") == result
    with case.runtime.connect() as db:
        context(db, USERS["owner"], B)
        assert db.scalar(text("SELECT count(*) FROM qms_evidence_import_entries")) == 0
    with pytest.raises(DBAPIError) as denied, case.runtime.begin() as db:
        context(db, USERS["member"], A)
        db.execute(text("DELETE FROM qms_evidence_import_entries"))
    assert sqlstate(denied.value) == "42501"
    with case.admin.connect() as db:
        assert (
            db.scalar(
                text(
                    "SELECT count(*) FROM audit_events WHERE action='control_instance_evidence.updated'"
                )
            )
            == 1
        )


def test_evidence_import_rolls_back_and_preserves_existing_drafts(boundary: Boundary) -> None:
    case = boundary
    instance, rows = evidence_target(case, 3)
    grant(case, "member", "projects.manage")
    base = "/control-instance-evidence/import-batches"
    case.call("POST", base, evidence_batch(instance, rows[:1]), role="member", expected=201)
    collision = evidence_batch(instance, rows[1:])
    collision["rows"][1]["source_id"] = "LEGACY-1"
    response = case.call("POST", base, collision, role="member", expected=409)
    assert response == {
        "detail": "evidence import conflicts with the destination or source provenance"
    }
    case.call("GET", f"{base}/{collision['batch_id']}?unit_id={SITE}", role="member", expected=404)
    state = case.call("GET", f"/control-instance-evidence?instance_id={instance}", role="member")
    assert [row["row_version"] for row in state] == [2, 1, 1]
    assert [row["evidence_summary"] for row in state[1:]] == ["", ""]
    case.call(
        "PATCH",
        f"/control-instance-evidence/{rows[2]['id']}",
        {"expected_version": 1, "evidence_summary": "Existing human draft"},
        role="member",
    )
    case.call("POST", base, evidence_batch(instance, rows[1:]), role="member", expected=409)
    state = case.call("GET", f"/control-instance-evidence?instance_id={instance}", role="member")
    assert state[1]["row_version"] == 1 and state[2]["evidence_summary"] == "Existing human draft"
    with case.admin.connect() as db:
        assert db.scalar(text("SELECT count(*) FROM qms_evidence_import_entries")) == 1


def test_evidence_import_requires_released_document_and_handles_parallel_replay(
    boundary: Boundary, monkeypatch: pytest.MonkeyPatch
) -> None:
    case = boundary
    instance, rows = evidence_target(case, 1)
    grant(case, "member", "projects.manage")
    doc, revision, _ = document(case, monkeypatch)
    payload = evidence_batch(instance, rows)
    payload["rows"][0].update({"document_id": doc["id"], "document_revision_id": revision["id"]})
    base = "/control-instance-evidence/import-batches"
    case.call("POST", base, payload, role="member", expected=409)
    case.call(
        "POST",
        path(doc, revision, "submit"),
        {"expected_version": revision["row_version"]},
        role="member",
    )
    case.call(
        "POST",
        path(doc, revision, "approve"),
        {"expected_version": revision["row_version"] + 1},
        role="admin",
    )
    case.call(
        "POST",
        path(doc, revision, "release"),
        {"expected_version": revision["row_version"] + 2},
        role="member",
    )
    barrier = Barrier(2)

    def send() -> tuple[int, dict[str, Any]]:
        barrier.wait(timeout=5)
        response = case.clients["member"].post(base, json=payload)
        return response.status_code, dict(response.json())

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(send) for _ in range(2)]
        results = [future.result(timeout=20) for future in futures]
    assert sorted(status for status, _receipt in results) == [200, 201]
    assert results[0][1] == results[1][1]
    state = case.call("GET", f"/control-instance-evidence?instance_id={instance}", role="member")[0]
    assert state["document_revision_id"] == revision["id"] and state["status"] == "draft"


def document(
    case: Boundary, monkeypatch: pytest.MonkeyPatch
) -> tuple[dict[str, Any], dict[str, Any], MemoryStorage]:
    grant(
        case,
        "member",
        "documents.read",
        "documents.author",
        "documents.review",
        "documents.approve",
        "documents.release",
    )
    grant(case, "admin", "documents.read", "documents.review", "documents.approve")
    storage = MemoryStorage()
    monkeypatch.setattr(documents, "get_object_storage", lambda: storage)
    monkeypatch.setattr(documents, "scan", lambda _payload: ScanVerdict.CLEAN)
    doc = case.call(
        "POST",
        "/documents",
        {
            "unit_id": str(SITE),
            "process_id": case.process,
            "code": "HTTP-DOC",
            "title": "Synthetic controlled procedure",
            "document_type": "procedure",
            "owner_user_id": str(USERS["member"]),
        },
        role="member",
        expected=201,
    )
    revision = case.call(
        "POST",
        f"/documents/{doc['id']}/revisions",
        {"revision": "1", "change_summary": "Synthetic first issue"},
        role="member",
        expected=201,
    )
    base = f"/documents/{doc['id']}/revisions/{revision['id']}"
    response = case.clients["member"].put(
        base + "/file", content=PDF, headers={"Content-Type": "application/pdf"}
    )
    assert response.status_code == 202, response.text
    assert response.json()["sha256"] == hashlib.sha256(PDF).hexdigest()
    assert response.json()["file_state"] == "clean"
    revision = case.call("GET", f"/documents/{doc['id']}/revisions", role="member")[0]
    return doc, revision, storage


def path(doc: dict[str, Any], revision: dict[str, Any], action: str) -> str:
    return f"/documents/{doc['id']}/revisions/{revision['id']}/{action}"


def prepare_review(
    case: Boundary, monkeypatch: pytest.MonkeyPatch
) -> tuple[dict[str, Any], dict[str, Any], MemoryStorage]:
    doc, revision, storage = document(case, monkeypatch)
    revision = case.call(
        "POST",
        path(doc, revision, "submit"),
        {"expected_version": revision["row_version"]},
        role="member",
    )
    return doc, revision, storage


def set_reviewer_profile(case: Boundary, capabilities: set[str]) -> None:
    for row in case.call("GET", "/qms-access/grants"):
        if (
            row["user_id"] == str(USERS["admin"])
            and row["status"] == "active"
            and row["capability"] not in capabilities
        ):
            case.call("POST", f"/qms-access/grants/{row['id']}/revoke")
    current = case.call("GET", f"/qms-access/effective?unit_id={SITE}", role="admin")
    assert set(current["capabilities"]) == capabilities


@pytest.mark.parametrize(
    ("action", "capability", "status"),
    [("reject", "documents.review", "rejected"), ("approve", "documents.approve", "approved")],
)
def test_minimal_reviewer_can_decide_without_parent_write_authority(
    boundary: Boundary, monkeypatch: pytest.MonkeyPatch, action: str, capability: str, status: str
) -> None:
    doc, revision, _ = prepare_review(boundary, monkeypatch)
    set_reviewer_profile(boundary, {capability})
    with boundary.runtime.begin() as db:
        context(db, user=USERS["admin"])
        assert db.scalar(text("SELECT id FROM qms_documents WHERE id=:id"), {"id": doc["id"]})
        assert (
            db.scalar(
                text("SELECT id FROM qms_documents WHERE id=:id FOR UPDATE"), {"id": doc["id"]}
            )
            is None
        )
    result = boundary.call(
        "POST",
        path(doc, revision, action),
        {"expected_version": revision["row_version"]},
        role="admin",
    )
    assert result["status"] == status and result["row_version"] == revision["row_version"] + 1
    with boundary.admin.connect() as db:
        parent = db.execute(
            text("SELECT row_version,status,current_revision_id FROM qms_documents WHERE id=:id"),
            {"id": doc["id"]},
        ).one()
        assert tuple(parent) == (doc["row_version"], "draft", None)
        assert (
            db.scalar(
                text(
                    "SELECT count(*) FROM audit_events WHERE resource_id=:id AND action=:action AND actor_user_id=:actor"
                ),
                {"id": revision["id"], "action": "revision." + status, "actor": USERS["admin"]},
            )
            == 1
        )
    boundary.call(
        "POST",
        path(doc, result, "release"),
        {"expected_version": result["row_version"]},
        role="admin",
        expected=404,
    )


def test_review_succeeds_while_a_parent_writer_holds_its_row_lock(
    boundary: Boundary, monkeypatch: pytest.MonkeyPatch
) -> None:
    doc, revision, _ = prepare_review(boundary, monkeypatch)
    set_reviewer_profile(boundary, {"documents.approve"})
    with ThreadPoolExecutor(max_workers=1) as pool, boundary.runtime.begin() as holder:
        context(holder, user=USERS["member"])
        assert holder.scalar(
            text("SELECT id FROM qms_documents WHERE id=:id FOR UPDATE"), {"id": doc["id"]}
        )
        future = pool.submit(
            boundary.clients["admin"].post,
            path(doc, revision, "approve"),
            json={"expected_version": revision["row_version"]},
        )
        response = future.result(timeout=5)
        assert response.status_code == 200, response.text


def approved(
    case: Boundary, monkeypatch: pytest.MonkeyPatch
) -> tuple[dict[str, Any], dict[str, Any], MemoryStorage]:
    doc, revision, storage = prepare_review(case, monkeypatch)
    revision = case.call(
        "POST",
        path(doc, revision, "approve"),
        {"expected_version": revision["row_version"]},
        role="admin",
    )
    return doc, revision, storage


def test_release_waits_for_parent_without_locking_a_child_first(
    boundary: Boundary, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Combined authority is explicit only to seed an approved revision on old code.
    doc, revision, _ = prepare_review(boundary, monkeypatch)
    grant(boundary, "admin", "documents.release")
    revision = boundary.call(
        "POST",
        path(doc, revision, "approve"),
        {"expected_version": revision["row_version"]},
        role="admin",
    )
    waiting = Event()

    def observe(
        _connection: Any, _cursor: Any, statement: str, _parameters: Any, _context: Any, _many: Any
    ) -> None:
        if "FROM qms_documents" in statement and "FOR UPDATE" in statement:
            waiting.set()

    with ThreadPoolExecutor(max_workers=1) as pool:
        with boundary.runtime.begin() as holder:
            context(holder, user=USERS["member"])
            assert holder.scalar(
                text("SELECT id FROM qms_documents WHERE id=:id FOR UPDATE"), {"id": doc["id"]}
            )
            event.listen(boundary.runtime, "before_cursor_execute", observe)
            try:
                future = pool.submit(
                    boundary.clients["member"].post,
                    path(doc, revision, "release"),
                    json={"expected_version": revision["row_version"]},
                )
                assert waiting.wait(timeout=5), "release must reach the held document"
                with boundary.runtime.begin() as probe:
                    context(probe, user=USERS["member"])
                    assert probe.scalar(
                        text(
                            "SELECT id FROM qms_document_revisions WHERE id=:id FOR UPDATE NOWAIT"
                        ),
                        {"id": revision["id"]},
                    )
            finally:
                event.remove(boundary.runtime, "before_cursor_execute", observe)
        response = future.result(timeout=5)
    assert response.status_code == 200, response.text


def snapshot(case: Boundary, revision_id: str) -> tuple[str, int, int]:
    with case.admin.connect() as db:
        row = db.execute(
            text("SELECT status,row_version FROM qms_document_revisions WHERE id=:id"),
            {"id": revision_id},
        ).one()
        events = db.scalar(
            text(
                "SELECT count(*) FROM audit_events WHERE resource_id=:id AND action IN ('revision.approved','revision.rejected','revision.released')"
            ),
            {"id": revision_id},
        )
    return str(row[0]), int(row[1]), int(events or 0)


def test_minimal_review_can_submit_reject_resubmit_then_independent_approval_and_release(
    boundary: Boundary, monkeypatch: pytest.MonkeyPatch
) -> None:
    doc, revision, _ = document(boundary, monkeypatch)
    set_reviewer_profile(boundary, {"documents.review"})
    revision = boundary.call(
        "POST",
        path(doc, revision, "submit"),
        {"expected_version": revision["row_version"]},
        role="admin",
    )
    revision = boundary.call(
        "POST",
        path(doc, revision, "reject"),
        {"expected_version": revision["row_version"]},
        role="admin",
    )
    revision = boundary.call(
        "POST",
        path(doc, revision, "submit"),
        {"expected_version": revision["row_version"]},
        role="admin",
    )
    boundary.call(
        "POST",
        path(doc, revision, "approve"),
        {"expected_version": revision["row_version"]},
        role="member",
        expected=403,
    )
    grant(boundary, "admin", "documents.approve")
    revision = boundary.call(
        "POST",
        path(doc, revision, "approve"),
        {"expected_version": revision["row_version"]},
        role="admin",
    )
    result = boundary.call(
        "POST",
        path(doc, revision, "release"),
        {"expected_version": revision["row_version"]},
        role="member",
    )
    assert result["status"] == "active"
    with boundary.admin.connect() as db:
        parent = db.execute(
            text("SELECT status,current_revision_id,row_version FROM qms_documents WHERE id=:id"),
            {"id": doc["id"]},
        ).one()
        assert tuple(parent) == ("active", UUID(result["id"]), doc["row_version"] + 1)


@pytest.mark.parametrize("action", ["approve", "reject", "submit", "release"])
def test_read_only_member_cannot_decide_or_release(
    boundary: Boundary, monkeypatch: pytest.MonkeyPatch, action: str
) -> None:
    doc, revision, _ = prepare_review(boundary, monkeypatch)
    set_reviewer_profile(boundary, {"documents.read"})
    before = snapshot(boundary, revision["id"])
    boundary.call(
        "POST",
        path(doc, revision, action),
        {"expected_version": revision["row_version"]},
        role="admin",
        expected=404,
    )
    assert snapshot(boundary, revision["id"]) == before


def test_minimal_review_does_not_gain_parent_update_authority(
    boundary: Boundary, monkeypatch: pytest.MonkeyPatch
) -> None:
    doc, revision, _ = prepare_review(boundary, monkeypatch)
    with boundary.runtime.begin() as db:
        context(db, user=USERS["admin"])
        result = db.execute(
            text(
                "UPDATE qms_documents SET title='Forbidden',row_version=row_version+1 WHERE id=:id RETURNING id"
            ),
            {"id": doc["id"]},
        ).first()
        assert result is None
    boundary.call(
        "POST",
        path(doc, revision, "approve"),
        {"expected_version": revision["row_version"]},
        role="admin",
    )
    with boundary.admin.connect() as db:
        assert (
            db.scalar(text("SELECT title FROM qms_documents WHERE id=:id"), {"id": doc["id"]})
            == doc["title"]
        )


def test_stale_command_and_missing_csrf_do_not_change_revision(
    boundary: Boundary, monkeypatch: pytest.MonkeyPatch
) -> None:
    doc, revision, _ = prepare_review(boundary, monkeypatch)
    before = snapshot(boundary, revision["id"])
    boundary.call(
        "POST",
        path(doc, revision, "approve"),
        {"expected_version": revision["row_version"] - 1},
        role="admin",
        expected=409,
    )
    client = boundary.clients["admin"]
    csrf = client.headers.pop("X-CSRF-Token")
    try:
        missing = client.post(
            path(doc, revision, "approve"),
            json={"expected_version": revision["row_version"]},
        )
        assert missing.status_code == 403
    finally:
        client.headers["X-CSRF-Token"] = csrf
    response = boundary.clients["admin"].post(
        path(doc, revision, "approve"),
        json={"expected_version": revision["row_version"]},
        headers={"X-CSRF-Token": "synthetic-wrong"},
    )
    assert response.status_code == 403
    assert snapshot(boundary, revision["id"]) == before


def test_ledger_failure_rolls_back_minimal_reviewer_decision(
    boundary: Boundary, monkeypatch: pytest.MonkeyPatch
) -> None:
    doc, revision, _ = prepare_review(boundary, monkeypatch)
    before = snapshot(boundary, revision["id"])

    def unavailable(*_args: Any, **_kwargs: Any) -> None:
        raise RuntimeError("synthetic ledger unavailable")

    monkeypatch.setattr(audit_service, "record_document", unavailable)
    with pytest.raises(RuntimeError, match="synthetic ledger unavailable"):
        boundary.clients["admin"].post(
            path(doc, revision, "approve"), json={"expected_version": revision["row_version"]}
        )
    assert snapshot(boundary, revision["id"]) == before


def test_parallel_approve_and_reject_have_one_winner_and_one_conflict(
    boundary: Boundary, monkeypatch: pytest.MonkeyPatch
) -> None:
    doc, revision, _ = prepare_review(boundary, monkeypatch)
    gate = Barrier(2)

    def decide(action: str) -> Any:
        gate.wait(timeout=5)
        return boundary.clients["admin"].post(
            path(doc, revision, action), json={"expected_version": revision["row_version"]}
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(decide, action) for action in ("approve", "reject")]
        results = [future.result(timeout=10) for future in futures]
    assert sorted(response.status_code for response in results) == [200, 409]
    state, version, events = snapshot(boundary, revision["id"])
    assert (
        state in {"approved", "rejected"} and version == revision["row_version"] + 1 and events == 1
    )


def test_revoked_approval_while_waiting_for_revision_lock_fails_closed(
    boundary: Boundary, monkeypatch: pytest.MonkeyPatch
) -> None:
    doc, revision, _ = prepare_review(boundary, monkeypatch)
    before = snapshot(boundary, revision["id"])
    waiting = Event()

    def observe(
        _connection: Any, _cursor: Any, statement: str, _parameters: Any, _context: Any, _many: Any
    ) -> None:
        if "FROM qms_document_revisions" in statement and "FOR UPDATE" in statement:
            waiting.set()

    with ThreadPoolExecutor(max_workers=1) as pool:
        with boundary.runtime.begin() as holder:
            context(holder, user=USERS["member"])
            assert holder.scalar(
                text("SELECT id FROM qms_document_revisions WHERE id=:id FOR UPDATE"),
                {"id": revision["id"]},
            )
            event.listen(boundary.runtime, "before_cursor_execute", observe)
            try:
                future = pool.submit(
                    boundary.clients["admin"].post,
                    path(doc, revision, "approve"),
                    json={"expected_version": revision["row_version"]},
                )
                assert waiting.wait(timeout=5)
                grant_id = next(
                    row["id"]
                    for row in boundary.call("GET", "/qms-access/grants")
                    if row["user_id"] == str(USERS["admin"])
                    and row["capability"] == "documents.approve"
                    and row["status"] == "active"
                )
                boundary.call("POST", f"/qms-access/grants/{grant_id}/revoke")
            finally:
                event.remove(boundary.runtime, "before_cursor_execute", observe)
        response = future.result(timeout=5)
    assert response.status_code == 403, response.text
    assert snapshot(boundary, revision["id"]) == before


def test_changing_company_does_not_carry_document_authority(
    boundary: Boundary, monkeypatch: pytest.MonkeyPatch
) -> None:
    doc, revision, _ = prepare_review(boundary, monkeypatch)
    before = snapshot(boundary, revision["id"])
    boundary.call("POST", "/auth/tenant", {"tenant_id": str(B)})
    for action in ("submit", "reject", "approve", "release"):
        boundary.call(
            "POST",
            path(doc, revision, action),
            {"expected_version": revision["row_version"]},
            expected=404,
        )
    with boundary.runtime.begin() as db:
        context(db, user=USERS["owner"], tenant=B)
        assert (
            db.scalar(text("SELECT id FROM qms_documents WHERE id=:id"), {"id": doc["id"]}) is None
        )
        assert (
            db.scalar(
                text("SELECT id FROM qms_document_revisions WHERE id=:id"), {"id": revision["id"]}
            )
            is None
        )
    assert snapshot(boundary, revision["id"]) == before


def test_parallel_releases_preserve_one_active_revision_and_current_pointer(
    boundary: Boundary, monkeypatch: pytest.MonkeyPatch
) -> None:
    doc, initial, _ = approved(boundary, monkeypatch)
    initial = boundary.call(
        "POST",
        path(doc, initial, "release"),
        {"expected_version": initial["row_version"]},
        role="member",
    )
    next_revisions = []
    for label in ("2", "3"):
        revision = boundary.call(
            "POST",
            f"/documents/{doc['id']}/revisions",
            {"revision": label, "change_summary": "Synthetic replacement"},
            role="member",
            expected=201,
        )
        response = boundary.clients["member"].put(
            path(doc, revision, "file"), content=PDF, headers={"Content-Type": "application/pdf"}
        )
        assert response.status_code == 202
        revision = next(
            row
            for row in boundary.call("GET", f"/documents/{doc['id']}/revisions", role="member")
            if row["id"] == revision["id"]
        )
        revision = boundary.call(
            "POST",
            path(doc, revision, "submit"),
            {"expected_version": revision["row_version"]},
            role="member",
        )
        revision = boundary.call(
            "POST",
            path(doc, revision, "approve"),
            {"expected_version": revision["row_version"]},
            role="admin",
        )
        next_revisions.append(revision)
    gate = Barrier(2)

    def release_one(revision: dict[str, Any]) -> Any:
        gate.wait(timeout=5)
        return boundary.clients["member"].post(
            path(doc, revision, "release"), json={"expected_version": revision["row_version"]}
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(release_one, revision) for revision in next_revisions]
        results = [future.result(timeout=10) for future in futures]
    assert [response.status_code for response in results] == [200, 200]
    with boundary.admin.connect() as db:
        rows = db.execute(
            text("SELECT id,status FROM qms_document_revisions WHERE document_id=:id"),
            {"id": doc["id"]},
        ).all()
        active = [str(row.id) for row in rows if row.status == "active"]
        assert len(active) == 1 and sum(row.status == "superseded" for row in rows) == 2
        parent = db.execute(
            text("SELECT current_revision_id,row_version FROM qms_documents WHERE id=:id"),
            {"id": doc["id"]},
        ).one()
        assert (
            str(parent.current_revision_id) == active[0]
            and parent.row_version == doc["row_version"] + 3
        )
        assert (
            db.scalar(
                text(
                    "SELECT count(*) FROM audit_events WHERE tenant_id=:tenant AND resource_id IN (SELECT id FROM qms_document_revisions WHERE document_id=:doc) AND action='revision.released'"
                ),
                {"tenant": A, "doc": doc["id"]},
            )
            == 3
        )


@pytest.mark.parametrize("ledger_failure", [False, True])
def test_ordered_switch_retires_previous_before_lower_uuid_and_rolls_back_atomically(
    boundary: Boundary, monkeypatch: pytest.MonkeyPatch, ledger_failure: bool
) -> None:
    identifiers = iter(
        UUID(value)
        for value in [
            "b1000000-0000-4000-8000-000000000001",
            "f1000000-0000-4000-8000-000000000001",
            "b2000000-0000-4000-8000-000000000001",
            "01000000-0000-4000-8000-000000000001",
            "b2000000-0000-4000-8000-000000000002",
        ]
    )
    monkeypatch.setattr(documents, "uuid4", lambda: next(identifiers))
    doc, previous, _ = approved(boundary, monkeypatch)
    previous = boundary.call(
        "POST",
        path(doc, previous, "release"),
        {"expected_version": previous["row_version"]},
        role="member",
    )
    target = boundary.call(
        "POST", f"/documents/{doc['id']}/revisions", {"revision": "2"}, role="member", expected=201
    )
    assert UUID(target["id"]) < UUID(previous["id"])
    response = boundary.clients["member"].put(
        path(doc, target, "file"), content=PDF, headers={"Content-Type": "application/pdf"}
    )
    assert response.status_code == 202
    target = next(
        row
        for row in boundary.call("GET", f"/documents/{doc['id']}/revisions", role="member")
        if row["id"] == target["id"]
    )
    target = boundary.call(
        "POST",
        path(doc, target, "submit"),
        {"expected_version": target["row_version"]},
        role="member",
    )
    target = boundary.call(
        "POST",
        path(doc, target, "approve"),
        {"expected_version": target["row_version"]},
        role="admin",
    )
    old_previous, old_target = snapshot(boundary, previous["id"]), snapshot(boundary, target["id"])
    if ledger_failure:

        def unavailable(*_args: Any, **_kwargs: Any) -> None:
            raise RuntimeError("synthetic replacement ledger unavailable")

        monkeypatch.setattr(audit_service, "record_document", unavailable)
        with pytest.raises(RuntimeError, match="synthetic replacement ledger unavailable"):
            boundary.clients["member"].post(
                path(doc, target, "release"), json={"expected_version": target["row_version"]}
            )
        assert snapshot(boundary, previous["id"]) == old_previous
        assert snapshot(boundary, target["id"]) == old_target
        expected_current, expected_version = previous["id"], doc["row_version"] + 1
    else:
        result = boundary.call(
            "POST",
            path(doc, target, "release"),
            {"expected_version": target["row_version"]},
            role="member",
        )
        assert result["status"] == "active"
        assert snapshot(boundary, previous["id"]) == (
            "superseded",
            old_previous[1] + 1,
            old_previous[2],
        )
        assert snapshot(boundary, target["id"]) == ("active", old_target[1] + 1, old_target[2] + 1)
        expected_current, expected_version = target["id"], doc["row_version"] + 2
    with boundary.admin.connect() as db:
        parent = db.execute(
            text("SELECT current_revision_id,row_version FROM qms_documents WHERE id=:id"),
            {"id": doc["id"]},
        ).one()
        assert (
            str(parent.current_revision_id) == expected_current
            and parent.row_version == expected_version
        )
        assert (
            db.scalar(
                text(
                    "SELECT count(*) FROM qms_document_revisions WHERE document_id=:id AND status='active'"
                ),
                {"id": doc["id"]},
            )
            == 1
        )
