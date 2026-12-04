"""Regression tests for Compose vendor digests and the Keycloak build base."""

import importlib.util
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "image_pins", ROOT / "scripts/check-third-party-image-pins.py"
)
assert SPEC and SPEC.loader
module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(module)


class PinTests(unittest.TestCase):
    def setUp(self):
        self.compose = (ROOT / "docker-compose.yml").read_text()
        self.keycloak_dockerfile = (ROOT / "infrastructure/ci/keycloak-sqlite.Dockerfile").read_text()
        match = re.search(
            r"chrislusf/seaweedfs:[^\s]+@sha256:[0-9a-f]{64}", self.compose
        )
        self.assertIsNotNone(match)
        self.seaweed = match.group(0)

    def test_repository_is_consistent(self):
        self.assertEqual(module.validate(self.compose, self.keycloak_dockerfile), [])

    def test_changed_digest_fails(self):
        changed = re.sub(r"(quay\.io/keycloak/keycloak:[^\s]+@sha256:)[0-9a-f]{64}",
                         lambda match: match.group(1) + "a" * 64, self.compose)
        self.assertNotEqual(changed, self.compose)
        self.assertIn(
            "keycloak: patched build base differs from the Compose pin",
            module.validate(changed, self.keycloak_dockerfile),
        )

    def test_clamav_bootstrap_cannot_drift_from_runtime(self):
        changed = re.sub(r"(clamav/clamav:[^\s]+@sha256:)[0-9a-f]{64}",
                         lambda match: match.group(1) + "a" * 64, self.compose, count=1)
        self.assertIn("clamav-database-bootstrap: image differs from ClamAV",
                      module.validate(changed, self.keycloak_dockerfile))

    def test_unpinned_image_fails(self):
        changed = self.compose.replace(self.seaweed, self.seaweed.split("@", 1)[0])
        self.assertNotEqual(changed, self.compose)
        self.assertIn(
            "seaweedfs: image is not digest-pinned",
            module.validate(changed, self.keycloak_dockerfile),
        )

    def test_missing_keycloak_base_fails(self):
        changed = self.keycloak_dockerfile.replace("AS keycloak-base", "AS other-base")
        self.assertIn(
            "keycloak: patched build base differs from the Compose pin",
            module.validate(self.compose, changed),
        )


if __name__ == "__main__":
    unittest.main()
