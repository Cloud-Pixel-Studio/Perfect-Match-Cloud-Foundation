import json
import os
import sys
import unittest
from pathlib import Path
from threading import Lock
from time import sleep
from unittest.mock import patch

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import ci_capacity_resources as resources
import ci_sustained_capacity as capacity


class SustainedCapacityTest(unittest.TestCase):
    def setUp(self):
        self.scope = capacity.DocumentScope("tenant-a", "author", "unit", "process")
        self.code = "CI-LOAD-UNIT"
        self.draft = {
            "id": "synthetic-record",
            "code": self.code,
            "tenant_id": self.scope.tenant_id,
            "unit_id": self.scope.unit_id,
            "process_id": self.scope.process_id,
            "owner_user_id": self.scope.creator_id,
            "created_by_user_id": self.scope.creator_id,
            "status": "draft",
            "row_version": 1,
            "current_revision_id": None,
        }
        self.event = {
            "resource_id": self.draft["id"],
            "actor_user_id": self.scope.creator_id,
            "new_values": {"code": self.code},
        }

    def test_full_profile_bounds_and_separates_write_permissions(self):
        read_request = capacity.Request("read", "/synthetic", lambda _: True)
        reads = (capacity.Arrival(True, read_request), capacity.Arrival(False, read_request))
        with httpx.Client() as client:
            outsider = capacity.Session(client, "tenant-b", "outsider")
            plans = [
                capacity.plan(rate, self.code, self.scope, outsider, reads, {}, Lock())
                for rate in capacity.RATES
            ]
        self.assertEqual([len(plan) for plan in plans], [1500, 3000, 4500])
        arrivals = [row for plan in plans for row in plan]
        permitted = [row.request for row in arrivals if row.request.status == 201]
        denied = [row.request for row in arrivals if row.request.status == 403]
        self.assertEqual(len(permitted), 360)
        self.assertEqual(len(denied), 180)
        self.assertEqual(len({request.body["code"] for request in permitted + denied}), 540)
        self.assertTrue(all(request.body["owner_user_id"] == "author" for request in permitted))
        self.assertTrue(all(request.body["owner_user_id"] == "outsider" for request in denied))
        self.assertFalse(
            denied[0].accepts(httpx.Response(403, json={"detail": "CSRF validation failed"}))
        )

    def test_reconciliation_detects_lost_duplicated_and_foreign_state(self):
        drafts = [self.draft]
        events = [self.event]
        acknowledged = {self.code: self.draft["id"]}

        def respond(request):
            if request.url.path == "/documents":
                return httpx.Response(200, json=drafts)
            if request.url.path == "/audit/events":
                return httpx.Response(200, json={"items": events, "next_cursor": None})
            raise AssertionError(request.url.path)

        with httpx.Client(transport=httpx.MockTransport(respond)) as client:
            author = capacity.Session(client, "tenant-a", "author")
            owner = capacity.Session(client, "tenant-a", "owner")

            def reconciled():
                return capacity.reconcile(
                    author, owner, self.scope, self.code, {self.code}, acknowledged
                )

            self.assertTrue(reconciled()["passed"])
            for broken in ([], [self.draft] * 2, [{**self.draft, "tenant_id": "tenant-b"}]):
                with self.subTest(rows=len(broken)):
                    drafts[:] = broken
                    self.assertFalse(reconciled()["passed"])
            drafts[:] = [self.draft]
            for broken in ([], [self.event] * 2, [{**self.event, "actor_user_id": "other"}]):
                with self.subTest(events=len(broken)):
                    events[:] = broken
                    self.assertFalse(reconciled()["passed"])
            events[:] = [self.event]
            acknowledged.clear()
            self.assertFalse(reconciled()["passed"])

    def test_reconciliation_reads_every_offset_and_cursor_without_double_counting(self):
        drafts = [
            {**self.draft, "id": f"draft-{index}", "code": f"{self.code}-{index:03d}"}
            for index in range(205)
        ]
        events = [
            {**self.event, "resource_id": row["id"], "new_values": {"code": row["code"]}}
            for row in drafts
        ]
        # An older creation from the seeded environment is outside this rehearsal.
        events.append({**self.event, "new_values": {"code": "DEMO-DOC-001"}})
        acknowledged = {row["code"]: row["id"] for row in drafts}
        offsets = []
        cursors = []

        def respond(request):
            params = request.url.params
            if request.url.path == "/documents":
                offset = int(params["offset"])
                offsets.append(offset)
                return httpx.Response(200, json=drafts[offset : offset + 101])
            if request.url.path == "/audit/events":
                cursor = params.get("cursor")
                cursors.append(cursor)
                offset = int(cursor or "0")
                next_cursor = str(offset + 100) if offset + 100 < len(events) else None
                return httpx.Response(
                    200, json={"items": events[offset : offset + 100], "next_cursor": next_cursor}
                )
            raise AssertionError("unexpected reconciliation route")

        with httpx.Client(transport=httpx.MockTransport(respond)) as client:
            author = capacity.Session(client, "tenant-a", "author")
            owner = capacity.Session(client, "tenant-a", "owner")

            def reconciled():
                return capacity.reconcile(
                    author, owner, self.scope, self.code, set(acknowledged), acknowledged
                )

            self.assertTrue(reconciled()["passed"])
            self.assertEqual(offsets, [0, 100, 200])
            self.assertEqual(cursors, [None, "100", "200"])
            events.append({**self.event, "new_values": {"code": f"{self.code}-orphan"}})
            self.assertFalse(reconciled()["passed"])
            events.pop()
            events[150] = events[149]
            self.assertFalse(reconciled()["passed"])

    def test_repeated_audit_cursor_is_rejected(self):
        transport = httpx.MockTransport(
            lambda _: httpx.Response(200, json={"items": [self.event], "next_cursor": "fixed"})
        )
        with httpx.Client(transport=transport) as client:
            owner = capacity.Session(client, "tenant-a", "owner")
            with self.assertRaisesRegex(capacity.ProbeError, "repeated audit cursor"):
                capacity.read_audit_pages(owner, 3)

    def test_receipt_tracks_the_exact_workflow_attempt(self):
        tests = sys.argv[:1]
        with (
            patch.object(capacity.sys, "argv", tests),
            patch.object(
                capacity, "validate_runner", return_value=("a" * 40, "42", Path("fixture"))
            ),
            patch.object(capacity, "docker", return_value="default") as docker,
            patch.object(capacity, "probe", return_value=([], {}, False)),
            patch.object(capacity, "write_atomic") as write,
            patch.dict(os.environ, {"GITHUB_RUN_ATTEMPT": "01"}, clear=True),
        ):
            with self.assertRaisesRegex(capacity.ProbeError, "workflow attempt"):
                capacity.main()
            docker.assert_not_called()
            os.environ["GITHUB_RUN_ATTEMPT"] = "2"
            self.assertEqual(capacity.main(), 1)
        self.assertEqual(write.call_args.args[1]["workflow_run_attempt"], "2")

    def test_scheduler_records_exhausted_sessions_without_queuing_requests(self):
        def limited(_client, request):
            sleep(0.1)
            return capacity.Sample(request.name, 100, "ok")

        request = capacity.Request("slow_read", "/synthetic", lambda _: True)
        with (
            httpx.Client() as client,
            patch.object(capacity, "STAGE_SECONDS", 0.1),
            patch.object(
                capacity,
                "sample_resources",
                return_value={"samples": capacity.MIN_RESOURCE_SAMPLES},
            ),
            patch.object(capacity, "measure", side_effect=limited),
        ):
            session = capacity.Session(client, "tenant-a", "author")
            stage = capacity.exercise(1000, [capacity.Arrival(True, request)] * 20, [session], [])
        self.assertFalse(stage["passed"])
        self.assertEqual(stage["requests"], 20)
        self.assertGreater(stage["scheduled_misses"], 0)
        self.assertEqual(stage["requests_dispatched"] + stage["scheduled_misses"], 20)
        self.assertIn(
            "session_unavailable", stage["operations"]["slow_read"]["unexpected_outcomes"]
        )

    def test_resource_parser_records_aggregate_cpu_memory_and_database_counts(self):
        output = "\n".join(
            json.dumps({"Name": name, "CPUPerc": "115.5%", "MemUsage": "50MiB / 800MiB"})
            for name in resources.CONTAINERS
        )
        with patch.object(resources, "docker", side_effect=[output, "12,6,2"]):
            containers, database = resources.observe()
        self.assertEqual(containers["api"], (115.5, 50 * 1024**2))
        self.assertEqual(database, (12, 6, 2))
        with (
            patch.object(resources, "docker", side_effect=[output, "12,6,13"]),
            self.assertRaises(capacity.ProbeError),
        ):
            resources.observe()


if __name__ == "__main__":
    unittest.main()
