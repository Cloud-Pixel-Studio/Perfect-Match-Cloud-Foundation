#!/usr/bin/env python3
"""Check the Java default trust store and OS TLS bundle of a Keycloak candidate."""

import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

# The roots named in https://access.redhat.com/security/vulnerabilities/RHSB-2026-012.
# Pin public keys (DER SubjectPublicKeyInfo) to also detect a certificate using the same key.
BLOCKED_KEYS = {
    "AAA Certificate Services": "bd153ed7b0434f6886b17bce8bbe84ed340c7132d702a8f4fa318f756ecbd6f3",
    "emSign ECC Root CA - G3": "8d417db2dd8bf5e3084d1e3f196d583849d81bdd4c00c70b9d39369e96b8c782",
}
CERTIFICATE = re.compile(
    rb"-----BEGIN CERTIFICATE-----[\r\nA-Za-z0-9+/=]+-----END CERTIFICATE-----"
)


def openssl(args: list[str], data: bytes) -> bytes:
    # Fixed command arguments below. Certificate bytes are supplied on stdin.
    return subprocess.run(  # noqa: S603
        ["/usr/bin/openssl", *args],
        input=data,
        check=True,
        capture_output=True,
        timeout=10,
    ).stdout


def inspect_certificates(content: bytes) -> dict:
    certificates = CERTIFICATE.findall(content)
    if not certificates or not (
        len(certificates)
        == content.count(b"-----BEGIN CERTIFICATE-----")
        == content.count(b"-----END CERTIFICATE-----")
    ):
        raise ValueError("Missing or malformed trust store certificates")
    fingerprints = set()
    for certificate in certificates:
        key = openssl(["x509", "-noout", "-pubkey"], certificate)
        spki = openssl(["pkey", "-pubin", "-outform", "DER"], key)
        fingerprints.add(hashlib.sha256(spki).hexdigest())
    return {
        "certificates": len(certificates),
        "bundle_sha256": hashlib.sha256(content).hexdigest(),
        "blocked_roots": sorted(
            name for name, key in BLOCKED_KEYS.items() if key in fingerprints
        ),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image-id", required=True)
    parser.add_argument("--java-store", required=True, type=Path)
    parser.add_argument("--system-bundle", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    try:
        args.output.unlink(missing_ok=True)
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", args.image_id):
            raise ValueError(
                "The candidate image ID must be a Docker configuration digest"
            )
        stores = {
            "java_default": inspect_certificates(args.java_store.read_bytes()),
            "os_tls": inspect_certificates(args.system_bundle.read_bytes()),
        }
        verified = not any(store["blocked_roots"] for store in stores.values())
        evidence = {
            "image_id": args.image_id,
            "advisory": "RHSB-2026-012",
            "verification_passed": verified,
            "stores": stores,
        }
        args.output.write_text(
            json.dumps(evidence, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
        if not verified:
            print(
                "A trust store contains a public key named in RHSB-2026-012.",
                file=sys.stderr,
            )
            return 1
        return 0
    except (ValueError, OSError, subprocess.SubprocessError) as exc:
        print(f"Trust store verification failed: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
