#!/usr/bin/env python3
"""Export and rehearse recovery of the exact images admitted by release CI."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import re
import shutil
import subprocess
import sys
from pathlib import Path

from release_image_evidence import DIGEST, ROLES, SHA, read_json, write_atomic

ARCHIVE = "images.tar.gz"
EVIDENCE = "release-image-evidence.json"
MANIFEST = "bundle.json"
HASH = re.compile(r"[0-9a-f]{64}")


def check_provenance(source_sha: str, run_id: str) -> None:
    if not SHA.fullmatch(source_sha) or not re.fullmatch(r"[1-9][0-9]*", run_id):
        raise ValueError("exact source SHA and workflow run ID required")


def require_regular(path: Path) -> None:
    if path.is_symlink() or not path.is_file():
        raise ValueError("expected a regular bundle file")


def read_evidence(path: Path, source_sha: str, run_id: str) -> tuple[dict[str, str], str]:
    require_regular(path)
    evidence, evidence_hash = read_json(path)
    if (
        not isinstance(evidence, dict)
        or type(evidence.get("schema_version")) is not int
        or evidence["schema_version"] != 1
        or evidence.get("source_sha") != source_sha
        or evidence.get("workflow_run_id") != run_id
        or evidence.get("integrity_verified") is not True
        or evidence.get("production_authorized") is not False
        or evidence.get("findings") != []
        or any(
            type(evidence.get(key)) is not int or evidence[key] != 0
            for key in ("high_or_critical_count", "secret_high_or_critical_count")
        )
    ):
        raise ValueError("bundle requires clean and verified integrated evidence")

    images = evidence.get("images")
    if not isinstance(images, list) or len(images) != len(ROLES):
        raise ValueError("bundle requires all six images")
    expected = {
        role: "pmcloud-postgres:local" if role == "postgres" else f"pmcloud-{role}:{source_sha}"
        for role in sorted(ROLES)
    }
    references: dict[str, str] = {}
    for image in images:
        if not isinstance(image, dict):
            raise ValueError("invalid audited image")
        role, image_id = image.get("role"), image.get("image_id")
        if (
            not isinstance(role, str)
            or role not in expected
            or image.get("reference") != expected[role]
            or expected[role] in references
            or not isinstance(image_id, str)
            or not DIGEST.fullmatch(image_id)
            or image_id in references.values()
            or image.get("identity_kind") != "docker_configuration_digest"
            or image.get("platform") != {"os": "linux", "architecture": "amd64"}
            or "registry_reference" not in image
            or image["registry_reference"] is not None
            or any(
                type(image.get(key)) is not int or image[key] != 0
                for key in ("high_or_critical", "secret_high_or_critical")
            )
        ):
            raise ValueError("invalid or duplicate audited image")
        references[expected[role]] = image_id
    return references, evidence_hash


def file_identity(path: Path) -> dict[str, str | int]:
    require_regular(path)
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            size += len(chunk)
            digest.update(chunk)
    return {"bytes": size, "sha256": digest.hexdigest()}


def docker_output(*args: str) -> str:
    return subprocess.run(  # noqa: S603
        ["docker", *args],  # noqa: S607
        check=True,
        text=True,
        stdout=subprocess.PIPE,
    ).stdout.strip()


def check_images(references: dict[str, str]) -> None:
    for reference, image_id in references.items():
        actual = docker_output(
            "image", "inspect", "--format", "{{.Id}} {{.Os}}/{{.Architecture}}", reference
        )
        if actual != f"{image_id} linux/amd64":
            raise ValueError(f"image differs from integrated evidence: {reference}")


def export_images(archive: Path, references: dict[str, str]) -> None:
    with (
        archive.open("xb") as output,
        subprocess.Popen(  # noqa: S603
            ["docker", "image", "save", *references],  # noqa: S607
            stdout=subprocess.PIPE,
        ) as saver,
    ):
        if saver.stdout is None:
            raise RuntimeError("could not open Docker image stream")
        with gzip.GzipFile(
            filename="", fileobj=output, mode="wb", compresslevel=1, mtime=0
        ) as data:
            shutil.copyfileobj(saver.stdout, data, length=1024 * 1024)
        if saver.wait():
            raise ValueError("Docker image export failed")


def pack(destination: Path, evidence: Path, source_sha: str, run_id: str) -> str:
    check_provenance(source_sha, run_id)
    require_regular(evidence)
    destination.mkdir(mode=0o700)
    shutil.copyfile(evidence, destination / EVIDENCE)
    references, evidence_hash = read_evidence(destination / EVIDENCE, source_sha, run_id)
    check_images(references)
    archive = destination / ARCHIVE
    export_images(archive, references)
    check_images(references)
    write_atomic(
        destination / MANIFEST,
        {
            "schema_version": 1,
            "source_sha": source_sha,
            "workflow_run_id": run_id,
            "archive": file_identity(archive),
            "evidence_sha256": evidence_hash,
            "production_authorized": False,
        },
    )
    return str(file_identity(destination / MANIFEST)["sha256"])


def restore(bundle: Path, expected_hash: str, source_sha: str, run_id: str, receipt: Path) -> None:
    check_provenance(source_sha, run_id)
    if not HASH.fullmatch(expected_hash):
        raise ValueError("expected a trusted manifest SHA-256")
    require_regular(bundle / MANIFEST)
    manifest, manifest_hash = read_json(bundle / MANIFEST)
    if (
        manifest_hash != expected_hash
        or not isinstance(manifest, dict)
        or type(manifest.get("schema_version")) is not int
        or manifest["schema_version"] != 1
        or manifest.get("source_sha") != source_sha
        or manifest.get("workflow_run_id") != run_id
        or manifest.get("production_authorized") is not False
    ):
        raise ValueError("bundle manifest differs from the trusted CI run")

    references, evidence_hash = read_evidence(bundle / EVIDENCE, source_sha, run_id)
    archive = bundle / ARCHIVE
    archive_identity = file_identity(archive)
    if archive_identity != manifest.get("archive") or evidence_hash != manifest.get(
        "evidence_sha256"
    ):
        raise ValueError("archive or scanner evidence differs from the manifest")
    if receipt.exists() or receipt.is_symlink() or receipt.parent.resolve() == bundle.resolve():
        raise ValueError("recovery receipt must be new and outside the bundle")

    inventory_format = "{{.ID}} {{.Repository}}:{{.Tag}}"
    if docker_output("image", "ls", "--all", "--no-trunc", "--format", inventory_format):
        raise ValueError("restore rehearsal requires an empty Docker daemon")
    docker_output("image", "load", "--input", str(archive))
    check_images(references)
    inventory = docker_output("image", "ls", "--all", "--no-trunc", "--format", inventory_format)
    if set(inventory.splitlines()) != {f"{image_id} {ref}" for ref, image_id in references.items()}:
        raise ValueError("restored Docker inventory differs from the six audited references")
    write_atomic(
        receipt,
        {
            **manifest,
            "manifest_sha256": manifest_hash,
            "images": references,
            "restored_into_empty_daemon": True,
        },
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    pack_command = commands.add_parser("pack")
    restore_command = commands.add_parser("restore")
    for command in (pack_command, restore_command):
        command.add_argument("--source-sha", required=True)
        command.add_argument("--run-id", required=True)
        command.add_argument("--bundle", type=Path, required=True)
    pack_command.add_argument("--evidence", type=Path, required=True)
    restore_command.add_argument("--manifest-sha256", required=True)
    restore_command.add_argument("--receipt", type=Path, required=True)
    args = parser.parse_args()
    try:
        if args.command == "pack":
            print(pack(args.bundle, args.evidence, args.source_sha, args.run_id))
        else:
            restore(args.bundle, args.manifest_sha256, args.source_sha, args.run_id, args.receipt)
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        print(f"Release image bundle rejected: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
