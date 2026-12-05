# ruff: noqa: S603
# Executables and inputs below are from the checkout or owned test fixtures.
"""Exercise the patched vendor PR gate and manual upstream scan filters."""

import copy
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/vendor-image-candidates.yml"
PR_SCAN = "Scan patched storage and antivirus and bind all PR candidate evidence"
PR_GATE = "Fail closed on PR candidate high or critical findings"
MANUAL_SCAN = "Scan candidate images (do not deploy)"
MANUAL_GATE = "Fail closed on high or critical vulnerabilities"
SHA = "a" * 40
ROLES = ("keycloak", "seaweedfs", "clamav")


class CandidateWorkflowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.content = WORKFLOW.read_text(encoding="utf-8")
        cls.jq = shutil.which("jq")

    def test_manual_scan_still_requires_pinned_official_candidates(self):
        self.assertRegex(self.content, r"(?m)^  workflow_dispatch:\s*$")
        for name in ("keycloak_image", "seaweedfs_image"):
            self.assertRegex(self.content, rf"(?m)^      {name}:\s*$")
        for step in (
            "Validate candidate references",
            "Scan Keycloak candidate with pinned Trivy action",
            MANUAL_SCAN,
            MANUAL_GATE,
        ):
            self.assertIn(
                "if: github.event_name == 'workflow_dispatch'", self._step(step)
            )
        validation = self._step("Validate candidate references")
        self.assertIn("sha256:", validation)
        self.assertIn("quay.io/keycloak/keycloak:", validation)
        self.assertIn("chrislusf/seaweedfs:", validation)
        self.assertIn(
            "image-ref: ${{ inputs.keycloak_image }}",
            self._step("Scan Keycloak candidate with pinned Trivy action"),
        )
        self.assertIn("artifacts/candidate-gate.json", self._step(MANUAL_GATE))
        self.assertIn(
            "if: always() && github.event_name == 'workflow_dispatch'",
            self._step("Preserve immutable scanner evidence"),
        )

    def test_pr_and_integrated_ci_build_same_commit_bound_recipes(self):
        build = self._step(
            "Build the same patched vendor images as Foundation security"
        )
        integrated = (ROOT / ".github/workflows/security.yml").read_text(
            encoding="utf-8"
        )
        builder = './scripts/build-ci-vendor-images.sh "$PMC_RELEASE_IMAGE_TAG"'
        self.assertIn(builder, build)
        self.assertIn(builder, integrated)
        self.assertIn("github.event.pull_request.head.sha || github.sha", self.content)
        self.assertNotIn("--vendor-ci-only", integrated)
        self.assertIn("docker image inspect", build)
        self.assertIn("pr-image-scan-started-at.txt", build)
        self.assertIn(
            "TRIVY_IMAGE_SRC: docker",
            self._step("Scan the patched Keycloak candidate on PR"),
        )
        scan = self._step(PR_SCAN)
        self.assertIn(
            "trivy image --image-src docker --format json --scanners vuln,secret", scan
        )
        self.assertIn("--vendor-ci-only", scan)
        for role in ROLES:
            self.assertIn(
                f'--report {role} "pmcloud-{role}:$PMC_RELEASE_IMAGE_TAG"', scan
            )
        self.assertNotIn("docker pull", build + scan)

    def test_builder_runs_only_for_the_checked_out_commit(self):
        git = shutil.which("git")
        self.assertIsNotNone(git, "git is required to check the build source")
        sha = subprocess.check_output(
            [git, "rev-parse", "HEAD"], cwd=ROOT, text=True
        ).strip()
        wrong_sha = "0" * 40
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            docker = folder / "docker"
            docker.write_text('#!/bin/sh\nprintf "%s\\n" "$*" >> "$BUILD_LOG"\n')
            docker.chmod(0o700)
            log = folder / "build.log"
            env = {
                **os.environ,
                "PATH": f"{folder}{os.pathsep}{os.environ['PATH']}",
                "BUILD_LOG": str(log),
            }
            builder = ROOT / "scripts/build-ci-vendor-images.sh"
            mismatch = subprocess.run(
                [str(builder), wrong_sha], cwd=ROOT, env=env, capture_output=True
            )
            self.assertNotEqual(mismatch.returncode, 0)
            self.assertFalse(log.exists())
            subprocess.run(
                [str(builder), sha], cwd=ROOT, env=env, capture_output=True, check=True
            )
            lines = log.read_text().splitlines()
            self.assertEqual(len(lines), len(ROLES))
            for role, target in (
                ("keycloak", "corretto-evaluation"),
                ("seaweedfs", "seaweedfs"),
                ("clamav", "clamav"),
            ):
                self.assertTrue(
                    any(
                        f"--target {target} --tag pmcloud-{role}:{sha}" in line
                        for line in lines
                    )
                )

    def test_manual_report_filter_accepts_known_severities_and_rejects_malformed_reports(
        self,
    ):
        program = self._program(MANUAL_SCAN, r'\s+"\$report"')
        rows = [{}, {"Vulnerabilities": None}, {"Vulnerabilities": []}]
        rows.extend(
            {"Vulnerabilities": [{"Severity": severity}]}
            for severity in ("UNKNOWN", "LOW", "MEDIUM", "HIGH", "CRITICAL")
        )
        bad = [{}, None, [], {"Results": []}, {"Results": False}, {"Results": [False]}]
        bad.extend(
            {"Results": [{"Vulnerabilities": value}]}
            for value in (False, True, 0, "", {})
        )
        bad.extend(
            {"Results": [{"Vulnerabilities": [finding]}]}
            for finding in (
                None,
                False,
                "HIGH",
                {},
                {"Severity": None},
                {"Severity": False},
                {"Severity": 0},
                {"Severity": ""},
                {"Severity": "high"},
                {"Severity": "OTHER"},
            )
        )
        for report, valid in [(dict(Results=[row]), True) for row in rows] + [
            (r, False) for r in bad
        ]:
            with self.subTest(report=report):
                self.assertEqual(self._execute(program, report).returncode == 0, valid)

    def test_manual_gate_requires_two_numeric_zero_counts(self):
        program = self._program(MANUAL_GATE)
        self.assertEqual(
            self._execute(
                program, {"high_or_critical": {"keycloak": 0, "seaweedfs": 0}}
            ).returncode,
            0,
        )
        for counts in (
            {},
            {"keycloak": 0},
            {"keycloak": False, "seaweedfs": 0},
            {"keycloak": 0, "seaweedfs": 1},
            {"keycloak": "0", "seaweedfs": 0},
        ):
            with self.subTest(counts=counts):
                self.assertNotEqual(
                    self._execute(program, {"high_or_critical": counts}).returncode, 0
                )

    def test_pr_gate_rejects_malformed_wrong_source_or_vulnerable_evidence(self):
        clean = {
            "source_sha": SHA,
            "workflow_run_id": "321",
            "integrity_verified": True,
            "production_authorized": False,
            "high_or_critical_count": 0,
            "secret_high_or_critical_count": 0,
            "images": [
                {
                    "role": role,
                    "reference": f"pmcloud-{role}:{SHA}",
                    "registry_reference": None,
                    "platform": {"os": "linux", "architecture": "amd64"},
                    "high_or_critical": 0,
                    "secret_high_or_critical": 0,
                }
                for role in ROLES
            ],
        }
        program = self._program(
            PR_GATE,
            prefix=r'\s+--arg sha "\$PMC_RELEASE_IMAGE_TAG" --arg run "\$GITHUB_RUN_ID"',
        )
        args = ("--arg", "sha", SHA, "--arg", "run", "321")
        self.assertEqual(self._execute(program, clean, *args).returncode, 0)
        for field, value in (
            ("source_sha", "old"),
            ("workflow_run_id", "other"),
            ("integrity_verified", False),
            ("production_authorized", True),
            ("high_or_critical_count", 1),
            ("secret_high_or_critical_count", 1),
            ("high_or_critical_count", "0"),
            ("images", clean["images"][:2]),
        ):
            with self.subTest(field=field, value=value):
                self.assertNotEqual(
                    self._execute(program, {**clean, field: value}, *args).returncode, 0
                )
        for field, value in (
            ("role", "seaweedfs"),
            ("reference", "quay.io/keycloak/keycloak:26.8.2"),
            ("registry_reference", "quay.io/keycloak/keycloak@sha256:" + "0" * 64),
            ("high_or_critical", 1),
            ("secret_high_or_critical", 1),
            ("platform", {"os": "linux", "architecture": "arm64"}),
        ):
            bad = copy.deepcopy(clean)
            bad["images"][0][field] = value
            with self.subTest(field=field):
                self.assertNotEqual(self._execute(program, bad, *args).returncode, 0)

    def test_pr_scan_preserves_secret_severity_and_redacts_match(self):
        program = self._program(PR_SCAN, r'\s+"\$scan_dir/\$role\.json"')
        finding = {
            "Severity": "HIGH",
            "RuleID": "synthetic-rule",
            "Match": "synthetic-only",
            "Code": {"Lines": [{"Content": "synthetic-only"}]},
        }
        result = self._execute(program, {"Results": [{"Secrets": [finding]}]})
        self.assertEqual(result.returncode, 0)
        sanitized = json.loads(result.stdout)["Results"][0]["Secrets"][0]
        self.assertEqual(sanitized["Severity"], "HIGH")
        self.assertEqual(sanitized["RuleID"], "synthetic-rule")
        self.assertNotIn("Match", sanitized)
        self.assertNotIn("Code", sanitized)

    def test_pr_upload_and_regressions_precede_gate(self):
        self.assertIn(
            "if: always() && github.event_name == 'pull_request'",
            self._step("Upload PR candidate evidence"),
        )
        for step in (
            "Upload PR candidate evidence",
            "Validate candidate workflow structure on PR",
        ):
            self.assertLess(
                self.content.index(f"name: {step}"),
                self.content.index(f"name: {PR_GATE}"),
            )

    def _program(self, step, suffix="", prefix=r"\s*"):
        programs = re.findall(
            r"jq -e" + prefix + r"\s+'([^']+)'" + suffix, self._step(step)
        )
        self.assertEqual(len(programs), 1)
        return programs[0]

    def _execute(self, program, report, *args):
        self.assertIsNotNone(
            self.jq, "jq is required to test the actual scanner filters"
        )
        return subprocess.run(
            [self.jq, "-e", *args, program],
            input=json.dumps(report),
            text=True,
            capture_output=True,
            check=False,
        )

    def _step(self, name):
        start = re.search(
            r"(?m)^      - name: " + re.escape(name) + r"\s*$", self.content
        )
        self.assertIsNotNone(start, f"Missing workflow step: {name}")
        next_step = re.search(
            r"(?m)^      - (?:name:|uses:)", self.content[start.end() :]
        )
        end = start.end() + next_step.start() if next_step else len(self.content)
        return self.content[start.start() : end]


if __name__ == "__main__":
    unittest.main()
