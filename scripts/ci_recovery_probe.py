"""Fingerprint a released synthetic document and its privacy and identity controls."""

from __future__ import annotations

import hashlib
import json
import sys
from contextlib import ExitStack
from pathlib import Path
from runpy import run_path
from typing import Any

import httpx
from dotenv import dotenv_values

IDENTITY = run_path(str(Path(__file__).with_name("runtime-controls-e2e.py")))
API = IDENTITY["API"]
WEB = "http://127.0.0.1:3000"
JWKS = "http://127.0.0.1:8080/realms/perfect-match/protocol/openid-connect/certs"


class ProbeError(Exception):
    """Expected failure with a fixed diagnostic and no response data."""


def require(condition: bool, detail: str) -> None:
    if not condition:
        raise ProbeError(detail)


def read(response: httpx.Response, detail: str) -> Any:
    require(response.status_code == 200, detail)
    return response.json()


def exact(rows: list[dict[str, Any]], key: str, value: str, detail: str) -> dict[str, Any]:
    matches = [row for row in rows if row[key] == value]
    require(len(matches) == 1, detail)
    return matches[0]


def select(client: httpx.Client, slug: str, *, exclusive: bool = False) -> str:
    tenants = read(client.get(f"{API}/auth/tenants"), "tenant directory")
    if exclusive:
        require(len(tenants) == 1, "unexpected tenant membership")
    tenant = exact(tenants, "slug", slug, "expected tenant membership missing")
    response = IDENTITY["post"](client, f"{API}/auth/tenant", {"tenant_id": tenant["id"]})
    require(response.status_code == 200, "tenant selection")
    return str(tenant["id"])


def fingerprint(snapshot: dict[str, Any]) -> str:
    return hashlib.sha256(
        json.dumps(snapshot, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def probe(env_file: Path) -> str:
    env = dotenv_values(env_file)
    require(
        env.get("PMC_ENVIRONMENT") == "development", "isolated development environment required"
    )
    with ExitStack() as stack:
        clients = {}
        identities = {}
        for role, username, key in (
            ("owner", "pmc-local-owner", "KEYCLOAK_OWNER_PASSWORD"),
            ("author", "pmc-user-a", "KEYCLOAK_USER_A_PASSWORD"),
            ("reviewer", "pmc-multi-user", "KEYCLOAK_MULTI_USER_PASSWORD"),
            ("outside", "pmc-user-b", "KEYCLOAK_USER_B_PASSWORD"),
        ):
            client = stack.enter_context(
                httpx.Client(follow_redirects=True, timeout=30, trust_env=False)
            )
            IDENTITY["login"](client, username, env[key])
            identities[role] = read(client.get(f"{API}/auth/me"), "identity lookup")["id"]
            clients[role] = client
        require(len(set(identities.values())) == 4, "identity accounts must be distinct")
        owner, author, reviewer, outside = (
            clients[role] for role in ("owner", "author", "reviewer", "outside")
        )
        tenant = select(author, "tenant-a", exclusive=True)
        require(
            select(owner, "tenant-a") == select(reviewer, "tenant-a") == tenant, "tenant mismatch"
        )
        other_tenant = select(outside, "tenant-b", exclusive=True)
        require(other_tenant != tenant, "expected two distinct tenants")
        denied = IDENTITY["post"](outside, f"{API}/auth/tenant", {"tenant_id": tenant})
        require(denied.status_code == 403, "unrelated tenant selection was not denied")

        units = read(owner.get(f"{API}/organization/units?limit=100"), "unit lookup")
        unit = exact(units, "code", "DEV-ACCESS-UI", "synthetic unit missing")
        rows = read(
            author.get(
                f"{API}/documents", params={"unit_id": unit["id"], "search": "DEMO-DOC-001"}
            ),
            "document lookup",
        )
        document = exact(rows, "code", "DEMO-DOC-001", "synthetic document missing")
        document_url = f"{API}/documents/{document['id']}"
        rows = read(author.get(f"{document_url}/revisions"), "revision lookup")
        revision = exact(rows, "id", document["current_revision_id"], "current revision missing")
        require(
            revision["status"] == "active"
            and revision["file_state"] == "clean"
            and revision["prepared_by_user_id"] == identities["author"]
            and revision["approved_by_user_id"] == identities["reviewer"],
            "released revision or independent approval differs",
        )

        path = f"/documents/{document['id']}/revisions/{revision['id']}/file"
        pdf = author.get(f"{WEB}/api/identity{path}")
        require(pdf.status_code == 200, "authorized PDF download")
        pdf_hash = hashlib.sha256(pdf.content).hexdigest()
        require(
            pdf_hash == revision["file_sha256"]
            and len(pdf.content) == revision["file_size"]
            and pdf.headers.get("Cache-Control") == "private, no-store",
            "private PDF content or cache control differs",
        )
        foreign = outside.get(f"{API}{path}")
        require(foreign.status_code in {403, 404}, "foreign tenant PDF was not denied")
        anonymous = stack.enter_context(httpx.Client(timeout=10, trust_env=False))
        require(anonymous.get(f"{API}{path}").status_code == 401, "anonymous PDF was not denied")

        events = []
        for action in ("revision.approved", "revision.released"):
            page = read(
                owner.get(f"{API}/audit/events", params={"action": action, "limit": 100}),
                "audit lookup",
            )
            event = exact(
                page["items"], "resource_id", revision["id"], "revision audit event missing"
            )
            require(event["actor_user_id"] == identities["reviewer"], "unexpected audit actor")
            events.append(event)
        jwks = read(anonymous.get(JWKS), "identity signing keys")
        require(bool(jwks.get("keys")), "identity signing keys missing")
        for client in clients.values():
            require(
                client.post(f"{API}/auth/logout", headers=IDENTITY["csrf"](client)).status_code
                == 204,
                "test session logout",
            )

        # IDs and audit payloads are inputs to a digest only. The receipt has no records or tokens.
        return fingerprint(
            {
                "identity_ids": identities,
                "identity_key_set": sorted(jwks["keys"], key=lambda key: key["kid"]),
                "tenant_ids": [tenant, other_tenant],
                "document": document,
                "revision": revision,
                "audit": events,
                "pdf_hash": pdf_hash,
                "foreign_pdf_status": foreign.status_code,
            }
        )


if __name__ == "__main__":
    try:
        print(probe(Path(sys.argv[1])))
    except Exception as error:  # noqa: BLE001 -- keep tokens, URLs, and payloads out of CI logs.
        safe = str(error) if isinstance(error, ProbeError) else type(error).__name__
        raise SystemExit(f"Recovery probe failed: {safe}") from None
