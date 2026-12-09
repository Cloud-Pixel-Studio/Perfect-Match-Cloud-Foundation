"""Measure bounded, authenticated reads on the synthetic hosted CI stack."""

from __future__ import annotations

import hashlib
import math
import os
import sys
from collections import Counter
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from dataclasses import dataclass
from pathlib import Path
from threading import Barrier
from time import perf_counter
from uuid import UUID

import httpx
from ci_recovery_probe import API, IDENTITY, WEB, ProbeError, exact, read, require, select
from dotenv import dotenv_values
from release_image_evidence import SHA, write_atomic

TIERS = (2, 8, 16)
ROUNDS = 8
P95_BUDGET_MS = 1500
TIER_BUDGET_SECONDS = 45
PORTAL = f"{WEB}/api/identity"


@dataclass(frozen=True)
class Request:
    name: str
    path: str
    accepts: Callable[[httpx.Response], bool]
    status: int = 200
    params: dict[str, str] | None = None
    body: dict[str, str] | None = None


@dataclass(frozen=True)
class Sample:
    operation: str
    elapsed_ms: float
    outcome: str


@dataclass(frozen=True)
class Session:
    client: httpx.Client
    tenant_id: str
    user_id: str


def validate_runner(env: dict[str, str]) -> tuple[str, str, Path]:
    sha = env.get("PMC_RELEASE_IMAGE_TAG", "")
    run_id = env.get("GITHUB_RUN_ID", "")
    runner_temp = env.get("RUNNER_TEMP", "")
    require(
        env.get("GITHUB_ACTIONS") == "true"
        and env.get("RUNNER_ENVIRONMENT") == "github-hosted"
        and env.get("RUNNER_OS") == "Linux"
        and bool(SHA.fullmatch(sha))
        and run_id.isascii()
        and run_id.isdecimal()
        and bool(runner_temp)
        and Path(runner_temp).is_absolute(),
        "hosted Linux Actions and exact source provenance required",
    )
    env_file = Path(runner_temp) / "pmcloud" / "dev.env"
    require(env_file.is_file() and not env_file.is_symlink(), "disposable CI fixture required")
    return sha, run_id, env_file


def measure(client: httpx.Client, request: Request) -> Sample:
    start = perf_counter()
    try:
        write = request.body is not None
        response = client.request(
            "POST" if write else "GET",
            f"{PORTAL}{request.path}",
            params=request.params,
            json=request.body,
            headers={**IDENTITY["csrf"](client), "Origin": WEB} if write else None,
            follow_redirects=False,
            timeout=4,
        )
        if response.status_code != request.status:
            outcome = f"http_{response.status_code}"
        else:
            outcome = "ok" if request.accepts(response) else "unexpected_content"
    except httpx.TimeoutException:
        outcome = "timeout"
    except httpx.HTTPError:
        outcome = "transport_error"
    except (ValueError, KeyError, TypeError):
        outcome = "unexpected_content"
    return Sample(request.name, (perf_counter() - start) * 1000, outcome)


def summarize(
    samples: list[Sample],
    expected: Counter[str],
    seconds: float,
    sessions: int,
    *,
    duration_budget_seconds: float = TIER_BUDGET_SECONDS,
) -> dict:
    operations = {}
    for name, count in sorted(expected.items()):
        received = [sample for sample in samples if sample.operation == name]
        timings = sorted(sample.elapsed_ms for sample in received)
        p95 = timings[math.ceil(len(timings) * 0.95) - 1] if timings else None
        failures = Counter(sample.outcome for sample in received if sample.outcome != "ok")
        operations[name] = {
            "expected": count,
            "requests": len(received),
            "p95_ms": round(p95, 2) if p95 is not None else None,
            "max_ms": round(timings[-1], 2) if timings else None,
            "unexpected_outcomes": dict(failures),
            "passed": len(received) == count
            and not failures
            and p95 is not None
            and p95 <= P95_BUDGET_MS,
        }
    return {
        "concurrent_sessions": sessions,
        "duration_seconds": round(seconds, 3),
        "requests": len(samples),
        "requests_per_second": round(len(samples) / seconds, 2),
        "passed": (
            Counter(sample.operation for sample in samples) == expected
            and all(operation["passed"] for operation in operations.values())
            and seconds <= duration_budget_seconds
        ),
        "operations": operations,
    }


def run_tier(users: list[tuple[httpx.Client, tuple[Request, ...]]]) -> dict:
    start_gate = Barrier(len(users))

    def journey(client: httpx.Client, requests: tuple[Request, ...]) -> list[Sample]:
        start_gate.wait(timeout=10)
        return [measure(client, request) for _ in range(ROUNDS) for request in requests]

    start = perf_counter()
    with ThreadPoolExecutor(max_workers=len(users)) as pool:
        pending = [pool.submit(journey, client, requests) for client, requests in users]
        samples = [sample for result in pending for sample in result.result()]
    expected = Counter(request.name for _, requests in users for request in requests)
    expected = Counter({name: count * ROUNDS for name, count in expected.items()})
    return summarize(samples, expected, perf_counter() - start, len(users))


def workload(author: Session) -> Callable[[Session, bool], tuple[Request, ...]]:
    units = read(author.client.get(f"{API}/organization/units?limit=100"), "synthetic unit lookup")
    unit = exact(units, "code", "DEV-ACCESS-UI", "synthetic unit missing")
    unit_id = str(UUID(unit["id"]))
    params = {"unit_id": unit_id, "search": "DEMO-DOC-001"}
    rows = read(author.client.get(f"{API}/documents", params=params), "document lookup")
    doc = exact(rows, "code", "DEMO-DOC-001", "synthetic document missing")
    doc_id = str(UUID(doc["id"]))
    rev_id = str(UUID(doc["current_revision_id"]))
    rows = read(author.client.get(f"{API}/documents/{doc_id}/revisions"), "revision lookup")
    revision = exact(rows, "id", rev_id, "synthetic revision missing")
    require(
        revision["file_state"] == "clean" and revision["status"] == "active",
        "released PDF required",
    )
    file_path = f"/documents/{doc_id}/revisions/{rev_id}/file"

    def requests(session: Session, is_author: bool) -> tuple[Request, ...]:
        def identity_matches(response: httpx.Response) -> bool:
            data = response.json()
            return data["id"] == session.user_id and data["current_tenant_id"] == session.tenant_id

        def units_match(response: httpx.Response) -> bool:
            rows = response.json()
            contains_fixture = any(row["id"] == unit_id for row in rows)
            return (
                response.headers.get("X-Tenant-ID") == session.tenant_id
                and contains_fixture == is_author
            )

        common = (
            Request("session_context", "/auth/me", identity_matches),
            Request("workspace_units", "/organization/units", units_match, params={"limit": "100"}),
        )
        if is_author:
            return (
                *common,
                Request(
                    "released_register",
                    "/documents",
                    lambda response: [row["id"] for row in response.json()] == [doc_id],
                    params=params,
                ),
                Request(
                    "private_pdf",
                    file_path,
                    lambda response: (
                        response.headers.get("Cache-Control") == "private, no-store"
                        and len(response.content) == revision["file_size"]
                        and hashlib.sha256(response.content).hexdigest() == revision["file_sha256"]
                    ),
                ),
            )
        return (
            *common,
            Request(
                "tenant_directory",
                "/auth/tenants",
                lambda response: [row["id"] for row in response.json()] == [session.tenant_id],
            ),
            Request(
                "foreign_pdf_denial",
                file_path,
                lambda response: response.json() == {"detail": "revision not found"},
                status=404,
            ),
        )

    return requests


def fixture_environment(env_file: Path) -> dict[str, str | None]:
    env = dotenv_values(env_file)
    require(env.get("PMC_ENVIRONMENT") == "development", "disposable development fixture required")
    return env


def open_session(
    stack: ExitStack,
    cleanup: list[bool],
    username: str,
    password: str | None,
    tenant_slug: str,
) -> Session:
    def logout() -> None:
        try:
            response = client.post(
                f"{API}/auth/logout", headers=IDENTITY["csrf"](client), timeout=4
            )
            cleanup.append(response.status_code == 204)
        except (httpx.HTTPError, KeyError):
            cleanup.append(False)

    client = stack.enter_context(httpx.Client(follow_redirects=True, timeout=20, trust_env=False))
    IDENTITY["login"](client, username, password)
    stack.callback(logout)
    tenant_id = select(client, tenant_slug, exclusive=True)
    user = read(client.get(f"{API}/auth/me"), "authenticated session")
    return Session(client, tenant_id, user["id"])


def probe(env_file: Path) -> tuple[list[dict], bool]:
    env = fixture_environment(env_file)
    with ExitStack() as stack:
        health = stack.enter_context(httpx.Client(timeout=10, trust_env=False))
        require(health.get(f"{API}/health").status_code == 200, "initial runtime health")
        sessions = []
        cleanup: list[bool] = []

        for index in range(TIERS[-1]):
            author = index % 2 == 0
            suffix = "a" if author else "b"
            password = env["KEYCLOAK_USER_A_PASSWORD" if author else "KEYCLOAK_USER_B_PASSWORD"]
            sessions.append(
                open_session(stack, cleanup, f"pmc-user-{suffix}", password, f"tenant-{suffix}")
            )
        require(
            len({s.client.cookies["pm_session"] for s in sessions}) == TIERS[-1],
            "duplicate session",
        )
        require(
            len({session.tenant_id for session in sessions}) == 2, "two isolated tenants required"
        )
        routes = workload(sessions[0])
        users = [
            (session.client, routes(session, index % 2 == 0))
            for index, session in enumerate(sessions)
        ]
        tiers = []
        for count in TIERS:
            tier = run_tier(users[:count])
            tiers.append(tier)
            if not tier["passed"]:
                break
        healthy = health.get(f"{API}/health").status_code == 200
    return tiers, healthy and len(cleanup) == TIERS[-1] and all(cleanup)


def main() -> int:
    if len(sys.argv) != 1:
        raise ProbeError("the synthetic workload accepts no target or profile arguments")
    sha, run_id, env_file = validate_runner(dict(os.environ))
    tiers, health_and_cleanup = probe(env_file)
    passed = (
        len(tiers) == len(TIERS) and all(tier["passed"] for tier in tiers) and health_and_cleanup
    )
    write_atomic(
        Path("artifacts/authenticated-capacity.json"),
        {
            "schema_version": 1,
            "source_sha": sha,
            "workflow_run_id": run_id,
            "synthetic": True,
            "production_authorized": False,
            "profile": "closed_authenticated_reads",
            "companies": 2,
            "rounds_per_session": ROUNDS,
            "budgets": {"p95_ms_per_operation": P95_BUDGET_MS, "tier_seconds": TIER_BUDGET_SECONDS},
            "tiers": tiers,
            "runtime_healthy_and_sessions_closed": health_and_cleanup,
            "passed": passed,
        },
    )
    print(
        f"Synthetic authenticated capacity {'passed' if passed else 'failed'}. See the metrics receipt."
    )
    return 0 if passed else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:  # noqa: BLE001 -- browser credentials and response values stay private.
        safe = str(error) if isinstance(error, ProbeError) else type(error).__name__
        raise SystemExit(f"Capacity probe stopped: {safe}") from None
