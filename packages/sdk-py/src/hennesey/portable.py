"""Hennesey-portable workspace snapshots (gzip'd tar + manifest), compatible with the TS SDK."""
from __future__ import annotations

import gzip
import hashlib
import io
import tarfile
from datetime import datetime, timezone
from typing import Any

IGNORE = {".hennesey-sandbox.json", ".hennesey-dead"}


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def build_snapshot(files: dict[str, bytes], dirs: list[str], root: str, provider: str, sandbox_id: str) -> dict[str, Any]:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.PAX_FORMAT) as tar:
        for d in sorted(dirs):
            info = tarfile.TarInfo(d)
            info.type = tarfile.DIRTYPE
            info.mode = 0o755
            tar.addfile(info)
        for path in sorted(files):
            data = files[path]
            info = tarfile.TarInfo(path)
            info.size = len(data)
            info.mode = 0o644
            tar.addfile(info, io.BytesIO(data))
    manifest = {
        "format": "hennesey-portable-v1",
        "root": root,
        "files": [{"path": p, "size": len(files[p]), "sha256": sha256_hex(files[p])} for p in sorted(files)],
        "created_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "source": {"provider": provider, "sandbox_id": sandbox_id},
    }
    return {"manifest": manifest, "data": gzip.compress(buf.getvalue())}


def unpack_snapshot(snap: dict[str, Any]) -> dict[str, bytes]:
    manifest = snap["manifest"]
    if manifest.get("format") != "hennesey-portable-v1":
        raise ValueError("Not a hennesey-portable-v1 snapshot")
    files: dict[str, bytes] = {}
    with tarfile.open(fileobj=io.BytesIO(gzip.decompress(snap["data"])), mode="r") as tar:
        for m in tar.getmembers():
            if m.isfile():
                f = tar.extractfile(m)
                files[m.name] = f.read() if f else b""
    for f in manifest["files"]:
        if f["path"] not in files:
            raise ValueError(f"Snapshot is corrupt: {f['path']} missing from archive")
        if sha256_hex(files[f["path"]]) != f["sha256"]:
            raise ValueError(f"Snapshot is corrupt: checksum mismatch for {f['path']}")
    return files
