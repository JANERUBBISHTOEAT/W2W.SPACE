import contextlib
import gzip
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[2] / ".github/scripts/verify-runtime-layers.py"
SPEC = importlib.util.spec_from_file_location("runtime_layers", SCRIPT)
tool = importlib.util.module_from_spec(SPEC)
with patch.object(sys, "dont_write_bytecode", True):
    SPEC.loader.exec_module(tool)
REVISION = "a" * 40


class RuntimeLayerTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.image = Path(temporary.name) / "image"
        self.blobs = self.image / "blobs/sha256"
        self.blobs.mkdir(parents=True)
        (self.image / "oci-layout").write_text('{"imageLayoutVersion":"1.0.0"}')
        self.base, self.base_id = self.layer(b"runtime")
        self.app, self.app_id = self.layer(b"application")
        self.donor = {"schemaVersion": 2, "layers": [self.base]}
        self.manifest = {"schemaVersion": 2, "layers": [self.base, self.app]}
        self.config = {"architecture": "amd64", "os": "linux",
                       "rootfs": {"type": "layers", "diff_ids": [self.base_id, self.app_id]},
                       "config": {"Labels": {"org.opencontainers.image.revision": REVISION},
                                  "Env": ["APP_REVISION=" + REVISION]}}

    def blob(self, data):
        digest = hashlib.sha256(data).hexdigest()
        (self.blobs / digest).write_bytes(data)
        return {"digest": "sha256:" + digest, "size": len(data)}

    def layer(self, contents):
        desc = self.blob(gzip.compress(contents, mtime=0))
        desc["mediaType"] = "application/vnd.oci.image.layer.v1.tar+gzip"
        return desc, "sha256:" + hashlib.sha256(contents).hexdigest()

    def write_image(self):
        self.manifest["config"] = self.blob(json.dumps(self.config).encode())
        image = self.blob(json.dumps(self.manifest).encode())
        (self.image / "index.json").write_text(json.dumps({"schemaVersion": 2, "manifests": [image]}))

    def verify(self, image=None):
        with contextlib.redirect_stdout(io.StringIO()):
            return tool.verify(self.donor, image or self.image, REVISION)

    def test_exact_shared_prefix_and_unique_download_inside_an_oci_archive(self):
        self.manifest["layers"].append(self.app)
        self.config["rootfs"]["diff_ids"].append(self.app_id)
        self.write_image()
        archive = self.image.parent / "final.tar"
        with tarfile.open(archive, "w") as output:
            for path in self.image.rglob("*"):
                if path.is_file():
                    output.add(path, arcname=str(path.relative_to(self.image)))
        self.assertEqual(self.verify(archive), (self.app["size"], 2 * len(b"application")))
        with tarfile.open(archive, "a") as output:
            output.add(self.image / "index.json", arcname="index.json")
        with self.assertRaisesRegex(ValueError, "duplicate archive entry"):
            self.verify(archive)

    def test_changed_or_reordered_donor_layer_fails(self):
        self.manifest["layers"].reverse()
        self.write_image()
        with self.assertRaisesRegex(ValueError, "deployed layer prefix"):
            self.verify()

    def test_corrupt_blob_or_unpacked_diff_id_fails(self):
        self.config["rootfs"]["diff_ids"][1] = self.base_id
        self.write_image()
        with self.assertRaisesRegex(ValueError, "diff ID"):
            self.verify()
        (self.blobs / self.app["digest"].split(":")[1]).write_bytes(b"corruption")
        with self.assertRaisesRegex(ValueError, "Layer blob differs"):
            self.verify()

    def test_wrong_platform_and_wrong_revision_fail(self):
        self.config["architecture"] = "arm64"
        self.write_image()
        with self.assertRaisesRegex(ValueError, "linux/amd64"):
            self.verify()
        self.config["architecture"] = "amd64"
        self.config["config"]["Env"] = []
        self.write_image()
        with self.assertRaisesRegex(ValueError, "requested revision"):
            self.verify()

    def test_budget_includes_compressed_and_unpacked_sizes(self):
        self.write_image()
        with patch.object(tool, "LIMIT", self.app["size"] + len(b"application") - 1):
            with self.assertRaisesRegex(ValueError, "incremental release budget"):
                self.verify()
