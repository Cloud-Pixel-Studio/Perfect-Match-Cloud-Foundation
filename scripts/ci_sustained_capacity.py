"""Exercise scheduled reads and audited draft writes in a disposable CI run."""

from __future__ import annotations

import os
import sys
from collections import Counter
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import ExitStack
from dataclasses import dataclass
from pathlib import Path
from queue import Empty, SimpleQueue
from threading import Event, Lock
from time import perf_counter, sleep
from uuid import UUID, uuid4

import httpx
from ci_authenticated_capacity import (
    API,
    Request,
    Sample,
    Session,
    fixture_environment,
    measure,
    open_session,
    summarize,
    validate_runner,
    workload,
)
from ci_capacity_resources import docker, sample_resources
from ci_recovery_probe import ProbeError, exact, read, require
from release_image_evidence import write_atomic

RATES = (25, 50, 75)
STAGE_SECONDS = 60
STAGE_DRAIN_BUDGET_SECONDS = 15
MIN_RESOURCE_SAMPLES = 10
SESSIONS_PER_COMPANY = 12
MAX_SCHEDULE_DELAY_SECONDS = 0.5
RECONCILIATION_PAGE_SIZE = 100


@dataclass(frozen=True)
class Arrival:
    author: bool
    request: Request


@dataclass(frozen=True)
class DocumentScope:
    tenant_id: str
    creator_id: str
    unit_id: str
    process_id: str

    def expected_draft(self, row: dict, code: str) -> bool:
        return (
            row["code"] == code
            and row["tenant_id"] == self.tenant_id
            and row["unit_id"] == self.unit_id
            and row["process_id"] == self.process_id
            and row["status"] == "draft"
            and row["row_version"] == 1
            and row["created_by_user_id"] == self.creator_id
            and row["owner_user_id"] == self.creator_id
            and row["current_revision_id"] is None
        )


def document_scope(author: Session) -> DocumentScope:
    units = read(author.client.get(f"{API}/organization/units?limit=100"), "unit lookup")
    unit = exact(units, "code", "DEV-ACCESS-UI", "synthetic unit missing")
    unit_id = str(UUID(unit["id"]))
    rows = read(
        author.client.get(
            f"{API}/documents", params={"unit_id": unit_id, "search": "DEMO-DOC-001"}
        ),
        "process lookup",
    )
    document = exact(rows, "code", "DEMO-DOC-001", "released document missing")
    return DocumentScope(
        author.tenant_id, author.user_id, unit_id, str(UUID(document["process_id"]))
    )


def plan(
    rate: int,
    prefix: str,
    scope: DocumentScope,
    outsider: Session,
    reads: tuple[Arrival, ...],
    acknowledged: dict[str, str],
    receipt_lock: Lock,
) -> list[Arrival]:
    def draft(code: str, author: bool) -> Arrival:
        def confirm(response: httpx.Response) -> bool:
            row = response.json()
            if not scope.expected_draft(row, code):
                return False
            with receipt_lock:
                acknowledged[code] = str(UUID(row["id"]))
            return True

        return Arrival(
            author,
            Request(
                "create_draft" if author else "foreign_write_denial",
                "/documents",
                confirm
                if author
                else lambda response: (
                    response.json() == {"detail": "QMS capability is not granted for this scope"}
                ),
                status=201 if author else 403,
                body={
                    "unit_id": scope.unit_id,
                    "process_id": scope.process_id,
                    "owner_user_id": scope.creator_id if author else outsider.user_id,
                    "code": code,
                    "title": "Synthetic capacity rehearsal draft",
                    "document_type": "procedure",
                },
            ),
        )

    arrivals = []
    for second in range(STAGE_SECONDS):
        for slot in range(rate):
            if slot < 3:
                arrivals.append(draft(f"{prefix}-{rate}-{second}-{slot}", slot != 2))
            else:
                arrivals.append(reads[(second * rate + slot - 3) % len(reads)])
    return arrivals


def exercise(
    rate: int, arrivals: list[Arrival], authors: list[Session], outsiders: list[Session]
) -> dict:
    idle: dict[bool, SimpleQueue[Session]] = {True: SimpleQueue(), False: SimpleQueue()}
    for author, sessions in ((True, authors), (False, outsiders)):
        for session in sessions:
            idle[author].put(session)

    def execute(arrival: Arrival, session: Session, planned_at: float) -> Sample:
        try:
            sample = measure(session.client, arrival.request)
            return Sample(sample.operation, (perf_counter() - planned_at) * 1000, sample.outcome)
        finally:
            idle[arrival.author].put(session)

    samples: list[Sample] = []
    submitted: list[Future[Sample]] = []
    stop = Event()
    with ThreadPoolExecutor(max_workers=len(authors) + len(outsiders) + 1) as pool:
        resources = pool.submit(sample_resources, stop)
        start = perf_counter()
        try:
            for position, arrival in enumerate(arrivals):
                planned_at = start + position / rate
                sleep(max(0.0, planned_at - perf_counter()))
                late = perf_counter() - planned_at
                if late > MAX_SCHEDULE_DELAY_SECONDS:
                    samples.append(Sample(arrival.request.name, late * 1000, "scheduler_late"))
                    continue
                try:
                    session = idle[arrival.author].get_nowait()
                except Empty:
                    samples.append(Sample(arrival.request.name, late * 1000, "session_unavailable"))
                    continue
                submitted.append(pool.submit(execute, arrival, session, planned_at))
            sleep(max(0.0, start + STAGE_SECONDS - perf_counter()))
            samples.extend(job.result() for job in submitted)
            elapsed = perf_counter() - start
        finally:
            stop.set()
        observations = resources.result()
    stage = summarize(
        samples,
        Counter(arrival.request.name for arrival in arrivals),
        elapsed,
        len(authors) + len(outsiders),
        duration_budget_seconds=STAGE_SECONDS + STAGE_DRAIN_BUDGET_SECONDS,
    )
    scheduled_misses = len(arrivals) - len(submitted)
    return {
        **stage,
        "offered_requests_per_second": rate,
        "measured_requests_per_second": round(len(submitted) / elapsed, 2),
        "scheduled_misses": scheduled_misses,
        "requests_dispatched": len(submitted),
        "resources": observations,
        "passed": stage["passed"]
        and scheduled_misses == 0
        and observations["samples"] >= MIN_RESOURCE_SAMPLES,
    }


def read_draft_pages(author: Session, unit_id: str, prefix: str, page_budget: int) -> list[dict]:
    drafts = []
    for page in range(page_budget):
        batch = read(
            author.client.get(
                f"{API}/documents",
                params={
                    "unit_id": unit_id,
                    "search": prefix,
                    "limit": RECONCILIATION_PAGE_SIZE,
                    "offset": page * RECONCILIATION_PAGE_SIZE,
                },
            ),
            "persisted drafts lookup",
        )
        require(
            isinstance(batch, list) and len(batch) <= RECONCILIATION_PAGE_SIZE + 1,
            "invalid document page",
        )
        # The register returns one lookahead row to signal another page.
        drafts.extend(batch[:RECONCILIATION_PAGE_SIZE])
        if len(batch) <= RECONCILIATION_PAGE_SIZE:
            return drafts
    raise ProbeError("document reconciliation exceeded its page budget")


def read_audit_pages(owner: Session, page_budget: int) -> list[dict]:
    rows = []
    seen_cursors: set[str] = set()
    params: dict[str, str | int] = {"action": "document.created", "limit": RECONCILIATION_PAGE_SIZE}
    for _ in range(page_budget):
        page = read(
            owner.client.get(f"{API}/audit/events", params=params), "independent audit lookup"
        )
        batch = page["items"]
        require(
            isinstance(batch, list) and len(batch) <= RECONCILIATION_PAGE_SIZE,
            "invalid audit page",
        )
        rows.extend(batch)
        cursor = page["next_cursor"]
        if cursor is None:
            return rows
        require(
            isinstance(cursor, str) and bool(cursor) and cursor not in seen_cursors and bool(batch),
            "invalid or repeated audit cursor",
        )
        seen_cursors.add(cursor)
        params["cursor"] = cursor
    raise ProbeError("audit reconciliation exceeded its page budget")


def reconcile(
    author: Session,
    owner: Session,
    scope: DocumentScope,
    prefix: str,
    planned_codes: set[str],
    acknowledged: dict[str, str],
) -> dict:
    # One additional page allows us to detect unexpected drafts or audit rows.
    page_budget = len(planned_codes) // RECONCILIATION_PAGE_SIZE + 2
    rows = read_draft_pages(author, scope.unit_id, prefix, page_budget)
    by_code = {row["code"]: row for row in rows}
    matched = {code: row["id"] for code, row in by_code.items() if scope.expected_draft(row, code)}
    matched_ids = set(matched.values())
    events = []
    for row in read_audit_pages(owner, page_budget):
        code = (row["new_values"] or {}).get("code")
        if row["resource_id"] in matched_ids or (
            isinstance(code, str) and code.startswith(f"{prefix}-")
        ):
            events.append((row["resource_id"], row["actor_user_id"], code))
    expected_events = [(doc_id, author.user_id, code) for code, doc_id in matched.items()]
    return {
        "expected": len(planned_codes),
        "acknowledged": len(acknowledged),
        "persisted": len(rows),
        "audit_events": len(events),
        "passed": bool(planned_codes)
        and len(rows) == len(by_code) == len(matched)
        and len(matched_ids) == len(matched)
        and planned_codes == set(matched)
        and acknowledged == matched
        and Counter(events) == Counter(expected_events),
    }


def probe(env_file: Path) -> tuple[list[dict], dict, bool]:
    env = fixture_environment(env_file)
    cleanup: list[bool] = []
    with ExitStack() as stack:
        health = stack.enter_context(httpx.Client(timeout=10, trust_env=False))
        require(health.get(f"{API}/health").status_code == 200, "initial runtime health")
        owner = open_session(
            stack, cleanup, "pmc-local-owner", env["KEYCLOAK_OWNER_PASSWORD"], "tenant-a"
        )
        authors = []
        outsiders = []
        for _ in range(SESSIONS_PER_COMPANY):
            authors.append(
                open_session(
                    stack, cleanup, "pmc-user-a", env["KEYCLOAK_USER_A_PASSWORD"], "tenant-a"
                )
            )
            outsiders.append(
                open_session(
                    stack, cleanup, "pmc-user-b", env["KEYCLOAK_USER_B_PASSWORD"], "tenant-b"
                )
            )
        clients = [owner, *authors, *outsiders]
        require(
            len({session.client.cookies["pm_session"] for session in clients}) == len(clients),
            "independent capacity sessions required",
        )
        author, outsider = authors[0], outsiders[0]
        require(
            owner.tenant_id == author.tenant_id != outsider.tenant_id, "expected separate companies"
        )
        scope = document_scope(author)
        routes = workload(author)
        author_routes = routes(author, True)
        outside_routes = routes(outsider, False)
        reads = tuple(
            arrival
            for a, b in zip(author_routes, outside_routes, strict=True)
            for arrival in (Arrival(True, a), Arrival(False, b))
        )
        prefix = f"CI-LOAD-{uuid4().hex[:8].upper()}"
        acknowledged: dict[str, str] = {}
        receipt_lock = Lock()
        planned_codes: set[str] = set()
        stages = []
        for rate in RATES:
            arrivals = plan(rate, prefix, scope, outsider, reads, acknowledged, receipt_lock)
            planned_codes.update(
                row.request.body["code"]
                for row in arrivals
                if row.author and row.request.body is not None
            )
            stage = exercise(rate, arrivals, authors, outsiders)
            stages.append(stage)
            if not stage["passed"]:
                break
        writes = reconcile(author, owner, scope, prefix, planned_codes, acknowledged)
        healthy = health.get(f"{API}/health").status_code == 200
    return stages, writes, healthy and len(cleanup) == len(clients) and all(cleanup)


def main() -> int:
    require(len(sys.argv) == 1, "the synthetic workload accepts no target or profile arguments")
    sha, run_id, env_file = validate_runner(dict(os.environ))
    attempt = os.environ.get("GITHUB_RUN_ATTEMPT", "")
    require(
        attempt.isascii() and attempt.isdecimal() and not attempt.startswith("0"),
        "hosted workflow attempt required",
    )
    require(
        not os.environ.get("DOCKER_HOST")
        and not os.environ.get("DOCKER_CONTEXT")
        and docker("context", "show") == "default",
        "local CI Docker daemon required",
    )
    stages, writes, healthy = probe(env_file)
    passed = (
        len(stages) == len(RATES)
        and all(stage["passed"] for stage in stages)
        and writes["passed"]
        and healthy
    )
    write_atomic(
        Path("artifacts/sustained-capacity.json"),
        {
            "schema_version": 1,
            "source_sha": sha,
            "workflow_run_id": run_id,
            "workflow_run_attempt": attempt,
            "synthetic": True,
            "production_authorized": False,
            "profile": "scheduled_authenticated_reads_and_draft_creation",
            "seconds_per_stage": STAGE_SECONDS,
            "runner_cpu_count": os.cpu_count(),
            "stages": stages,
            "write_reconciliation": writes,
            "runtime_healthy_and_sessions_closed": healthy,
            "passed": passed,
        },
    )
    print(
        f"Scheduled synthetic capacity {'passed' if passed else 'failed'}. See the metrics receipt."
    )
    return 0 if passed else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:  # noqa: BLE001 -- keep synthetic credentials and payloads out of CI logs.
        safe = str(error) if isinstance(error, ProbeError) else type(error).__name__
        raise SystemExit(f"Scheduled capacity stopped: {safe}") from None
