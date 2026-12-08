import gzip
import io
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import release_image_bundle as bundle

SOURCE = "a" * 40
RUN = "12345"


class ReleaseImageBundleTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.bundle = self.root / "bundle"
        self.evidence = self.root / "review.json"
        self.receipt = self.root / "receipt.json"
        images = []
        for index, role in enumerate(sorted(bundle.ROLES), 1):
            tag = "local" if role == "postgres" else SOURCE
            images.append(
                {
                    "role": role,
                    "reference": f"pmcloud-{role}:{tag}",
                    "image_id": f"sha256:{index:064x}",
                    "identity_kind": "docker_configuration_digest",
                    "registry_reference": None,
                    "platform": {"os": "linux", "architecture": "amd64"},
                    "high_or_critical": 0,
                    "secret_high_or_critical": 0,
                },
            )
        self.review = {
            "schema_version": 1,
            "source_sha": SOURCE,
            "workflow_run_id": RUN,
            "integrity_verified": True,
            "production_authorized": False,
            "high_or_critical_count": 0,
            "secret_high_or_critical_count": 0,
            "findings": [],
            "images": images,
        }
        self.references = {row["reference"]: row["image_id"] for row in images}
        self.commands = []
        self.loaded = False
        self.extra = False
        self.mismatch = False
        command_patch = patch.object(bundle, "docker_output", side_effect=self.docker)
        command_patch.start()
        self.addCleanup(command_patch.stop)

    def docker(self, action, command, *args):
        assert action == "image"
        self.commands.append(command)
        if command == "inspect":
            image_id = self.references[args[-1]]
            if self.loaded and self.mismatch:
                image_id = "sha256:" + "9" * 64
            return f"{image_id} linux/amd64"
        if command == "ls":
            inventory = [f"{image_id} {ref}" for ref, image_id in self.references.items()]
            if self.extra:
                inventory.append("sha256:" + "9" * 64 + " other:latest")
            return "\n".join(inventory) if self.loaded else ""
        if command == "load":
            with gzip.open(args[-1], "rb") as archive:
                self.assertEqual(archive.read(), b"synthetic Docker image stream")
            self.loaded = True
            return ""
        raise AssertionError(f"unexpected Docker command {command}")

    def pack(self):
        bundle.write_atomic(self.evidence, self.review)
        with patch.object(bundle.subprocess, "Popen") as process:
            saver = process.return_value.__enter__.return_value
            saver.stdout = io.BytesIO(b"synthetic Docker image stream")
            saver.wait.return_value = 0
            manifest_hash = bundle.pack(self.bundle, self.evidence, SOURCE, RUN)
            process.assert_called_once_with(
                ["docker", "image", "save", *self.references], stdout=bundle.subprocess.PIPE
            )
        self.commands.clear()
        return manifest_hash

    def restore(self, manifest_hash):
        bundle.restore(self.bundle, manifest_hash, SOURCE, RUN, self.receipt)

    def test_round_trip_checks_clean_store_and_image_identity(self):
        manifest_hash = self.pack()
        self.restore(manifest_hash)
        payload, _ = bundle.read_json(self.receipt)
        self.assertEqual(payload["images"], self.references)
        self.assertEqual(payload["manifest_sha256"], manifest_hash)
        self.assertIs(payload["restored_into_empty_daemon"], True)
        self.assertIs(payload["production_authorized"], False)
        self.assertEqual(self.commands, ["ls", "load", *(["inspect"] * 6), "ls"])

    def test_cannot_overwrite_an_existing_bundle(self):
        manifest_hash = self.pack()
        with self.assertRaises(FileExistsError):
            bundle.pack(self.bundle, self.evidence, SOURCE, RUN)
        _, after = bundle.read_json(self.bundle / bundle.MANIFEST)
        self.assertEqual(manifest_hash, after)
        self.assertEqual(self.commands, [])

    def test_failed_export_never_writes_a_manifest(self):
        bundle.write_atomic(self.evidence, self.review)
        with patch.object(bundle.subprocess, "Popen") as process:
            saver = process.return_value.__enter__.return_value
            saver.stdout = io.BytesIO(b"partial image stream")
            saver.wait.return_value = 1
            with self.assertRaisesRegex(ValueError, "export failed"):
                bundle.pack(self.bundle, self.evidence, SOURCE, RUN)
        self.assertFalse((self.bundle / bundle.MANIFEST).exists())

    def test_pack_rejects_failed_or_mismatched_evidence_before_export(self):
        for key, value in (
            ("source_sha", "b" * 40),
            ("workflow_run_id", "1"),
            ("integrity_verified", 1),
            ("production_authorized", True),
            ("high_or_critical_count", 1),
            ("secret_high_or_critical_count", False),
            ("images", [self.review["images"][0]] * 6),
        ):
            with self.subTest(key=key):
                bundle.write_atomic(self.evidence, {**self.review, key: value})
                with self.assertRaises(ValueError):
                    bundle.pack(self.bundle, self.evidence, SOURCE, RUN)
                self.assertEqual(self.commands, [])
                self.assertFalse((self.bundle / bundle.MANIFEST).exists())
                (self.bundle / bundle.EVIDENCE).unlink()
                self.bundle.rmdir()

    def test_restore_rejects_stale_or_tampered_files_before_using_docker(self):
        manifest_hash = self.pack()
        for filename in (bundle.MANIFEST, bundle.ARCHIVE, bundle.EVIDENCE):
            with self.subTest(filename=filename):
                target = self.bundle / filename
                original = target.read_bytes()
                target.write_bytes(original + b" ")
                with self.assertRaises(ValueError):
                    self.restore(manifest_hash)
                self.assertEqual(self.commands, [])
                self.assertFalse(self.receipt.exists())
                target.write_bytes(original)
        with self.assertRaisesRegex(ValueError, "trusted CI run"):
            bundle.restore(self.bundle, manifest_hash, SOURCE, "999", self.receipt)
        self.assertEqual(self.commands, [])

    def test_restore_rejects_a_nonempty_daemon_without_loading(self):
        manifest_hash = self.pack()
        self.loaded = True
        with self.assertRaisesRegex(ValueError, "empty Docker daemon"):
            self.restore(manifest_hash)
        self.assertEqual(self.commands, ["ls"])
        self.assertFalse(self.receipt.exists())

    def test_restore_rejects_wrong_ids_and_extra_images_without_a_receipt(self):
        manifest_hash = self.pack()
        for expected in ("differs from integrated evidence", "Docker inventory differs"):
            with self.subTest(expected=expected):
                self.loaded = False
                self.mismatch = expected.startswith("differs")
                self.extra = not self.mismatch
                with self.assertRaisesRegex(ValueError, expected):
                    self.restore(manifest_hash)
                self.assertFalse(self.receipt.exists())


if __name__ == "__main__":
    unittest.main()
