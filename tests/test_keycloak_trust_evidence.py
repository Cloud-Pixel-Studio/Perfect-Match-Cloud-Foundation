import hashlib
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts import keycloak_trust_evidence as evidence


class KeycloakTrustEvidenceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with tempfile.TemporaryDirectory() as directory:
            key = Path(directory) / "synthetic.key"
            cls.certificate = evidence.openssl(
                [
                    "req",
                    "-x509",
                    "-newkey",
                    "ec",
                    "-pkeyopt",
                    "ec_paramgen_curve:prime256v1",
                    "-nodes",
                    "-keyout",
                    str(key),
                    "-subj",
                    "/CN=Synthetic baseline",
                ],
                b"",
            )
            cls.same_key_certificate = evidence.openssl(
                [
                    "req",
                    "-new",
                    "-x509",
                    "-key",
                    str(key),
                    "-subj",
                    "/CN=Synthetic renamed",
                ],
                b"",
            )

    def test_reads_java_list_and_pem_bundle(self):
        result = evidence.inspect_certificates(
            b"Alias name: synthetic\n" + self.certificate
        )
        self.assertEqual(result["certificates"], 1)
        self.assertEqual(result["blocked_roots"], [])

    def test_identifies_same_public_key_under_another_certificate(self):
        public_key = evidence.openssl(["x509", "-noout", "-pubkey"], self.certificate)
        spki = evidence.openssl(["pkey", "-pubin", "-outform", "DER"], public_key)
        with patch.dict(
            evidence.BLOCKED_KEYS, {"Synthetic root": hashlib.sha256(spki).hexdigest()}
        ):
            result = evidence.inspect_certificates(self.same_key_certificate)
        self.assertEqual(result["blocked_roots"], ["Synthetic root"])

    def test_rejects_empty_and_incomplete_exports(self):
        for bundle in (
            b"",
            self.certificate + b"-----BEGIN CERTIFICATE-----",
            b"-----BEGIN CERTIFICATE-----\nZm9v\n-----END CERTIFICATE-----",
        ):
            with (
                self.subTest(bundle_size=len(bundle)),
                self.assertRaises((ValueError, subprocess.CalledProcessError)),
            ):
                evidence.inspect_certificates(bundle)

    def test_workflows_select_same_explicit_target_and_require_a_clean_scan(self):
        root = Path(__file__).resolve().parents[1]
        recipe = (root / "infrastructure/ci/keycloak-sqlite.Dockerfile").read_text()
        workflow = (
            root / ".github/workflows/keycloak-sqlite-candidate.yml"
        ).read_text()
        self.assertTrue(
            recipe.rstrip().endswith("FROM sqlite-runtime AS sqlite-default")
        )
        integrated = (root / ".github/workflows/security.yml").read_text()
        builder = (root / "scripts/build-ci-vendor-images.sh").read_text()
        self.assertIn("--target corretto-evaluation", workflow)
        self.assertIn("--target corretto-evaluation", builder)
        self.assertIn('build-ci-vendor-images.sh "$PMC_RELEASE_IMAGE_TAG"', integrated)
        for ci in (workflow, integrated):
            self.assertIn("collect-keycloak-trust-evidence.sh", ci)
        self.assertIn("docker inspect --format '{{.Image}}'", workflow)
        self.assertIn(".high_or_critical_count == 0", workflow)
        self.assertIn(".high_or_critical_count == 0", integrated)

    def test_refuses_trust_evidence_from_an_image_other_than_the_scanned_image(self):
        collector = (
            Path(__file__).resolve().parents[1]
            / "scripts/collect-keycloak-trust-evidence.sh"
        )
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            output = folder / "evidence.json"
            output.write_text('{"verification_passed":true}')
            docker = folder / "docker"
            docker.write_text(
                "#!/bin/sh\n[ \"$1\" = inspect ] || exit 90\nprintf 'sha256:%064d\\n' 1\n"
            )
            docker.chmod(0o700)
            result = subprocess.run(  # noqa: S603
                [str(collector), "a" * 64, "sha256:" + "0" * 64, str(output)],
                capture_output=True,
                env={**os.environ, "PATH": f"{folder}{os.pathsep}{os.environ['PATH']}"},
                timeout=5,
            )
            self.assertEqual(result.returncode, 1)
            self.assertIn(b"does not match the scanned image", result.stderr)
            self.assertFalse(output.exists())
