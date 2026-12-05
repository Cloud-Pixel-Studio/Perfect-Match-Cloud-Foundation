import hashlib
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

    def test_integrated_build_keeps_the_sqlite_only_default(self):
        root = Path(__file__).resolve().parents[1]
        recipe = (root / "infrastructure/ci/keycloak-sqlite.Dockerfile").read_text()
        workflow = (
            root / ".github/workflows/keycloak-sqlite-candidate.yml"
        ).read_text()
        self.assertTrue(
            recipe.rstrip().endswith("FROM sqlite-runtime AS sqlite-default")
        )
        self.assertIn("--target guava-evaluation", workflow)
        self.assertIn("docker inspect --format '{{.Image}}'", workflow)
        self.assertIn('--image-id "$config_id"', workflow)
