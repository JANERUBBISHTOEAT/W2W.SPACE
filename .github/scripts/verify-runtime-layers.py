#!/usr/bin/env python3
"""Measure the exact linux/amd64 OCI image against the deployed registry manifest."""

import argparse
import contextlib
import gzip
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import sys
import tarfile


LIMIT = 16 * 1024 * 1024
SHA256 = re.compile(r"sha256:[0-9a-f]{64}")
LAYER_COMPRESSION = {
    "application/vnd.oci.image.layer.v1.tar": "none",
    "application/vnd.oci.image.layer.v1.tar+gzip": "gzip",
    "application/vnd.docker.image.rootfs.diff.tar": "none",
    "application/vnd.docker.image.rootfs.diff.tar.gzip": "gzip",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


@contextlib.contextmanager
def open_layout(image):
    if image.is_dir():
        yield lambda name: (image / name).open("rb")
        return
    # Read members in place. Extracting the archive would duplicate every layer.
    with tarfile.open(image, mode="r:") as archive:
        files = {}
        for member in archive:
            name = str(PurePosixPath(member.name))
            if member.isdir():
                continue
            require(member.isfile() and name not in files, "Unexpected or duplicate archive entry " + name)
            files[name] = member
        yield lambda name: archive.extractfile(files[name])


def descriptor(desc):
    digest, size = desc["digest"], desc["size"]
    require(SHA256.fullmatch(digest) and type(size) is int and size >= 0, "Invalid OCI descriptor")
    return "blobs/sha256/" + digest.split(":", 1)[1]


def read_json_blob(open_member, desc):
    with open_member(descriptor(desc)) as stream:
        data = stream.read()
    require(len(data) == desc["size"] and "sha256:" + hashlib.sha256(data).hexdigest() == desc["digest"],
            "Manifest or configuration content does not match its descriptor")
    return json.loads(data)


def hash_stream(stream):
    digest = hashlib.sha256()
    size = 0
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        digest.update(chunk)
        size += len(chunk)
    return "sha256:" + digest.hexdigest(), size


def layers(manifest):
    result = manifest.get("layers")
    require(manifest.get("schemaVersion") == 2 and isinstance(result, list) and result,
            "Expected a single image manifest with filesystem layers")
    for layer in result:
        descriptor(layer)
        require(layer.get("mediaType") in LAYER_COMPRESSION, "Unsupported layer media type")
    return result


def verify(donor, image, revision):
    require(re.fullmatch(r"[0-9a-f]{40}", revision), "Expected a full commit SHA")
    shared = layers(donor)
    with open_layout(image) as open_member:
        with open_member("oci-layout") as stream:
            require(json.load(stream).get("imageLayoutVersion") == "1.0.0", "Invalid OCI layout version")
        with open_member("index.json") as stream:
            index = json.load(stream)
        require(index.get("schemaVersion") == 2 and len(index["manifests"]) == 1,
                "Expected one runnable manifest in the OCI output (disable attestation export)")
        image_desc = index["manifests"][0]
        manifest = read_json_blob(open_member, image_desc)
        current = layers(manifest)
        config = read_json_blob(open_member, manifest["config"])
        for platform in (image_desc.get("platform", config), config):
            require(platform.get("os") == "linux" and platform.get("architecture") == "amd64"
                    and platform.get("variant") in (None, "", "v1"), "Expected a linux/amd64 image")
        runtime = config["config"]
        require(runtime["Labels"].get("org.opencontainers.image.revision") == revision and
                [e for e in runtime["Env"] if e.startswith("APP_REVISION=")] == ["APP_REVISION=" + revision],
                "Image configuration does not identify the requested revision")
        diff_ids = config["rootfs"]["diff_ids"]
        require(config["rootfs"]["type"] == "layers" and len(current) == len(diff_ids),
                "Filesystem layers and rootfs diff IDs do not align")
        require(len(current) > len(shared), "Expected application layers after the deployed image")
        for base, candidate in zip(shared, current):
            require((base["digest"], base["size"], LAYER_COMPRESSION[base["mediaType"]]) ==
                    (candidate["digest"], candidate["size"], LAYER_COMPRESSION[candidate["mediaType"]]),
                    "The deployed layer prefix differs at " + base["digest"])

        print(f"Shared deployed OCI layers {len(shared)}/{len(shared)}")
        download = unpacked = 0
        seen = {layer["digest"] for layer in shared}
        for number, (layer, diff_id) in enumerate(zip(current, diff_ids)):
            path = descriptor(layer)
            with open_member(path) as stream:
                digest, size = hash_stream(stream)
            require((digest, size) == (layer["digest"], layer["size"]), "Layer blob differs from descriptor " + path)
            raw_digest, raw_size = digest, size
            if LAYER_COMPRESSION[layer["mediaType"]] == "gzip":
                with open_member(path) as stream, gzip.GzipFile(fileobj=stream, mode="rb") as contents:
                    raw_digest, raw_size = hash_stream(contents)
            require(diff_id == raw_digest, "Unpacked layer differs from the rootfs diff ID for " + digest)
            if number >= len(shared):
                # A repeated blob transfers once, but under a new parent it still
                # needs a separate unpacked filesystem snapshot.
                added_download = 0 if digest in seen else size
                seen.add(digest)
                download += added_download
                unpacked += raw_size
                print(f"Application layer {digest}  blob_bytes={size}  download_bytes={added_download}  unpacked_tar_bytes={raw_size}")
        print(f"Additional download_bytes={download}  unpacked_tar_bytes={unpacked}  combined_bytes={download + unpacked}  limit_bytes={LIMIT}")
        require(download + unpacked <= LIMIT, "Application layers exceed the incremental release budget")
        return download, unpacked


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--donor-manifest", required=True, type=Path)
    parser.add_argument("--image", required=True, type=Path)
    parser.add_argument("--revision", required=True)
    args = parser.parse_args()
    try:
        verify(json.loads(args.donor_manifest.read_bytes()), args.image, args.revision)
    except (ValueError, TypeError, KeyError, EOFError, OSError, tarfile.TarError) as error:
        sys.exit("OCI layer verification failed: " + str(error))
