import sys
import tempfile
import unittest
from collections import Counter
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import ci_authenticated_capacity as capacity


class AuthenticatedCapacityTest(unittest.TestCase):
    def test_requires_hosted_ci_and_rejects_linked_fixtures(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = Path(directory) / "pmcloud" / "dev.env"
            fixture.parent.mkdir()
            fixture.touch()
            env = {
                "GITHUB_ACTIONS": "true",
                "RUNNER_ENVIRONMENT": "github-hosted",
                "RUNNER_OS": "Linux",
                "PMC_RELEASE_IMAGE_TAG": "a" * 40,
                "GITHUB_RUN_ID": "1234",
                "RUNNER_TEMP": directory,
            }
            self.assertEqual(capacity.validate_runner(env), ("a" * 40, "1234", fixture))
            for key, value in (
                ("GITHUB_ACTIONS", "false"),
                ("RUNNER_OS", "macOS"),
                ("RUNNER_ENVIRONMENT", "self-hosted"),
                ("PMC_RELEASE_IMAGE_TAG", "main"),
                ("GITHUB_RUN_ID", "none"),
                ("RUNNER_TEMP", "relative"),
            ):
                with self.subTest(key=key), self.assertRaises(capacity.ProbeError):
                    capacity.validate_runner({**env, key: value})
            fixture.unlink()
            fixture.symlink_to(Path(directory) / "not-a-ci-fixture")
            with self.assertRaises(capacity.ProbeError):
                capacity.validate_runner(env)

    def test_expected_denials_are_distinct_from_payload_http_and_timeout_errors(self):
        request = capacity.Request(
            "foreign_pdf_denial",
            "/synthetic",
            lambda response: response.json() == {"detail": "revision not found"},
            status=404,
        )

        def server(incoming):
            self.assertEqual(incoming.url.host, "127.0.0.1")
            return httpx.Response(404, json={"detail": "revision not found"})

        with httpx.Client(transport=httpx.MockTransport(server)) as client:
            self.assertEqual(capacity.measure(client, request).outcome, "ok")
        for status, expected in ((200, "http_200"), (503, "http_503"), (404, "unexpected_content")):
            with (
                self.subTest(status=status),
                httpx.Client(
                    transport=httpx.MockTransport(lambda _, code=status: httpx.Response(code))
                ) as client,
            ):
                self.assertEqual(capacity.measure(client, request).outcome, expected)

        def timeout(_request):
            raise httpx.ReadTimeout("synthetic timeout")

        with httpx.Client(transport=httpx.MockTransport(timeout)) as client:
            self.assertEqual(capacity.measure(client, request).outcome, "timeout")

    def test_gate_requires_complete_samples_and_enforces_p95_for_each_operation(self):
        sample = capacity.Sample
        baseline = [sample("register", 34, "ok")] * 20
        expected = Counter(register=20)
        report = capacity.summarize(baseline, expected, 5, 2)
        self.assertTrue(report["passed"])
        self.assertEqual(report["operations"]["register"]["p95_ms"], 34)
        self.assertEqual(report["requests_per_second"], 4)
        self.assertTrue(
            capacity.summarize(baseline, expected, 61, 2, duration_budget_seconds=75)["passed"]
        )
        for samples, duration in (
            (baseline[:-1], 5),
            (baseline + [sample("unplanned", 3, "ok")], 5),
            (baseline[:-1] + [sample("register", 30, "http_500")], 5),
            (baseline[:-2] + [sample("register", 1700, "ok")] * 2, 5),
            (baseline, 46),
        ):
            with self.subTest(duration=duration, count=len(samples)):
                self.assertFalse(capacity.summarize(samples, expected, duration, 2)["passed"])

    def test_one_tier_completes_every_session_round_through_the_fixed_origin(self):
        route = capacity.Request("workspace", "/synthetic", lambda res: res.json() == {"ok": True})
        server = httpx.MockTransport(lambda _: httpx.Response(200, json={"ok": True}))
        with httpx.Client(transport=server) as first, httpx.Client(transport=server) as second:
            receipt = capacity.run_tier([(first, (route,)), (second, (route,))])
        self.assertTrue(receipt["passed"])
        self.assertEqual(receipt["requests"], 2 * capacity.ROUNDS)
        self.assertEqual(receipt["operations"]["workspace"]["expected"], 2 * capacity.ROUNDS)


if __name__ == "__main__":
    unittest.main()
