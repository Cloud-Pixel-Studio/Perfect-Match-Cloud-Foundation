#!/usr/bin/env python3
"""Require base Compose digest pins and the same trusted base in the Keycloak build."""
from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SERVICES = ("seaweedfs", "keycloak", "clamav", "clamav-database-bootstrap")
PIN = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*@sha256:[0-9a-f]{64}$")


def validate(compose: str, keycloak_dockerfile: str) -> list[str]:
    errors = []
    images = {}
    for service in SERVICES:
        section = re.search(r"^  " + service + r":\s*\n(?P<body>(?:^    .*\n|^\s*\n)*)", compose, re.M)
        if not section:
            errors.append(f"{service}: service missing")
            continue
        match = re.search(r"^    image:\s*(\S+)\s*$", section.group("body"), re.M)
        if not match:
            errors.append(f"{service}: image missing")
            continue
        image = match.group(1)
        if not PIN.fullmatch(image):
            errors.append(f"{service}: image is not digest-pinned")
            continue
        images[service] = image
    if "keycloak" in images:
        bases = re.findall(
            r"^[ \t]*FROM[ \t]+(\S+)[ \t]+AS[ \t]+keycloak-base[ \t]*$",
            keycloak_dockerfile,
            re.M | re.I,
        )
        if bases != [images["keycloak"]]:
            errors.append("keycloak: patched build base differs from the Compose pin")
    if "clamav" in images and "clamav-database-bootstrap" in images:
        if images["clamav"] != images["clamav-database-bootstrap"]:
            errors.append("clamav-database-bootstrap: image differs from ClamAV")
    return errors


def main() -> int:
    compose = (ROOT / "docker-compose.yml").read_text(encoding="utf-8")
    keycloak_dockerfile = (ROOT / "infrastructure/ci/keycloak-sqlite.Dockerfile").read_text(
        encoding="utf-8"
    )
    errors = validate(compose, keycloak_dockerfile)
    if errors:
        for error in errors:
            print(f"ERROR: {error}", file=sys.stderr)
        return 1
    print("Base Compose vendor digests and the Keycloak build pin are valid.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
