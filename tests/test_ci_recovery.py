import subprocess
import tempfile
import unittest
from pathlib import Path
from runpy import run_path

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"


class RecoveryRehearsalTest(unittest.TestCase):
    def test_unsafe_runner_or_docker_endpoint_is_rejected_before_docker(self):
        with tempfile.TemporaryDirectory() as directory:
            docker = Path(directory) / "docker"
            docker.write_text("#!/bin/bash\n: > docker-was-called\nexit 97\n")
            docker.chmod(0o700)
            base = {
                "PATH": f"{directory}:/usr/bin:/bin",
                "GITHUB_ACTIONS": "true",
                "RUNNER_ENVIRONMENT": "github-hosted",
                "RUNNER_OS": "Linux",
                "GITHUB_RUN_ID": "12345",
                "GITHUB_RUN_ATTEMPT": "1",
                "PMC_RELEASE_IMAGE_TAG": "b" * 40,
            }
            for override in (
                {"GITHUB_ACTIONS": "false"},
                {"RUNNER_ENVIRONMENT": "self-hosted"},
                {"RUNNER_OS": "macOS"},
                {"DOCKER_HOST": "tcp://test.invalid:1234"},
                {"DOCKER_CONTEXT": "remote"},
                {"PMC_RELEASE_IMAGE_TAG": "latest"},
                {"GITHUB_RUN_ID": "unknown"},
            ):
                with self.subTest(override=override):
                    result = subprocess.run(  # noqa: S603
                        ["/bin/bash", str(SCRIPTS / "rehearse-ci-recovery.sh")],
                        cwd=directory,
                        env={**base, **override},
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertEqual(result.returncode, 1)
                    self.assertIn("requires an isolated hosted Linux Actions run", result.stderr)
                    self.assertFalse((Path(directory) / "docker-was-called").exists())

    def test_fingerprint_is_order_independent_and_tracks_business_changes(self):
        probe = run_path(str(SCRIPTS / "ci_recovery_probe.py"))
        snapshot = {
            "revision": {"status": "active", "row_version": 4},
            "keys": ["synthetic"],
            "approval": "reviewer-a",
            "pdf": "sha256-synthetic-example",
        }
        compute = probe["fingerprint"]
        original = compute(snapshot)
        self.assertEqual(compute(dict(reversed(list(snapshot.items())))), original)
        for key, new_value in (
            ("revision", {"row_version": 4, "status": "draft"}),
            ("keys", ["a-different-signing-key"]),
            ("approval", "unknown"),
            ("pdf", "different-bytes"),
        ):
            with self.subTest(key=key):
                self.assertNotEqual(compute({**snapshot, key: new_value}), original)


if __name__ == "__main__":
    unittest.main()
