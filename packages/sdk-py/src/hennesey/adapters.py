"""Sandbox adapters for the Python SDK.

``LocalAdapter`` uses the same on-disk layout as the TypeScript LocalAdapter, so Python
and TypeScript workers can share local sandboxes. ``MockAdapter`` is in-memory with
failure injection. Other providers: implement the ``SandboxAdapter`` protocol.
"""
from __future__ import annotations

import json
import secrets
import shutil
import subprocess
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Protocol

from .errors import NotFound, ProviderUnavailable
from .portable import IGNORE, build_snapshot, unpack_snapshot


def _new_id(prefix: str) -> str:
    return f"{prefix}_{int(time.time() * 1000):x}{secrets.token_hex(8)}"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class SandboxAdapter(Protocol):
    provider: str

    def create(self, workspace_path: str | None = None, sandbox_id: str | None = None) -> dict[str, Any]: ...
    def pause(self, sandbox_id: str) -> dict[str, Any]: ...
    def resume(self, sandbox_id: str, snap: dict[str, Any]) -> None: ...
    def get_state(self, sandbox_id: str) -> dict[str, Any]: ...
    def is_alive(self, sandbox_id: str) -> bool: ...
    def exec(self, sandbox_id: str, cmd: str, cwd: str | None = None, timeout: float | None = None) -> dict[str, Any]: ...
    def read_file(self, sandbox_id: str, path: str) -> bytes | None: ...
    def write_file(self, sandbox_id: str, path: str, data: bytes | str) -> None: ...
    def delete_file(self, sandbox_id: str, path: str) -> None: ...
    def list_dir(self, sandbox_id: str, path: str) -> list[dict[str, Any]]: ...
    def snapshot_workspace(self, sandbox_id: str, path: str) -> dict[str, Any]: ...
    def restore_workspace(self, sandbox_id: str, path: str, snap: dict[str, Any]) -> None: ...
    def destroy(self, sandbox_id: str) -> None: ...


def _walk(adapter: Any, sid: str, root: str) -> tuple[dict[str, bytes], list[str]]:
    files: dict[str, bytes] = {}
    dirs: list[str] = []
    stack = [root]
    base = root.rstrip("/")
    while stack:
        d = stack.pop()
        for e in adapter.list_dir(sid, d):
            if e["name"] in IGNORE:
                continue
            rel = e["path"][len(base) + 1:]
            if e["type"] == "dir":
                dirs.append(rel)
                stack.append(e["path"])
            else:
                data = adapter.read_file(sid, e["path"])
                if data is not None:
                    files[rel] = data
    return files, dirs


def snapshot_via_files(adapter: Any, sid: str, root: str) -> dict[str, Any]:
    files, dirs = _walk(adapter, sid, root)
    return build_snapshot(files, dirs, root, adapter.provider, sid)


def restore_via_files(adapter: Any, sid: str, root: str, snap: dict[str, Any]) -> None:
    files = unpack_snapshot(snap)
    try:
        existing, _ = _walk(adapter, sid, root)
    except Exception:
        existing = {}
    base = root.rstrip("/")
    for rel in existing:
        if rel not in files:
            adapter.delete_file(sid, f"{base}/{rel}")
    for rel, data in files.items():
        adapter.write_file(sid, f"{base}/{rel}", data)


class MockAdapter:
    """In-memory sandboxes with failure injection (kill, provider outage)."""

    provider = "mock"

    def __init__(self) -> None:
        self._boxes: dict[str, dict[str, Any]] = {}
        self._snaps: dict[str, dict[str, bytes]] = {}
        self.provider_down = False

    def kill(self, sandbox_id: str) -> None:
        if sandbox_id in self._boxes:
            self._boxes[sandbox_id]["alive"] = False

    def _gate(self) -> None:
        if self.provider_down:
            raise ProviderUnavailable("mock provider is down (simulated outage)")

    def _box(self, sid: str) -> dict[str, Any]:
        self._gate()
        b = self._boxes.get(sid)
        if not b:
            raise NotFound(f"Sandbox {sid} not found")
        if not b["alive"]:
            raise ProviderUnavailable(f"Sandbox {sid} is dead")
        return b

    @staticmethod
    def _norm(p: str) -> str:
        parts: list[str] = []
        for seg in p.replace("\\", "/").split("/"):
            if seg in ("", "."):
                continue
            if seg == "..":
                if parts:
                    parts.pop()
            else:
                parts.append(seg)
        return "/" + "/".join(parts)

    def create(self, workspace_path: str | None = None, sandbox_id: str | None = None) -> dict[str, Any]:
        self._gate()
        sid = sandbox_id or _new_id("sbx")
        ws = workspace_path or "/workspace"
        self._boxes[sid] = {"files": {}, "alive": True, "workspace": ws}
        return {"id": sid, "provider": "mock", "workspace_path": ws}

    def pause(self, sandbox_id: str) -> dict[str, Any]:
        b = self._box(sandbox_id)
        ref = _new_id("msnap")
        self._snaps[ref] = dict(b["files"])
        return {"provider": "mock", "ref": ref, "created_at": _now(), "sandbox_id": sandbox_id}

    def resume(self, sandbox_id: str, snap: dict[str, Any]) -> None:
        self._gate()
        self._boxes[sandbox_id] = {"files": dict(self._snaps[snap["ref"]]), "alive": True, "workspace": "/workspace"}

    def get_state(self, sandbox_id: str) -> dict[str, Any]:
        self._box(sandbox_id)
        return {"open_files": [], "running_pids": [], "browser_sessions": []}

    def is_alive(self, sandbox_id: str) -> bool:
        if self.provider_down:
            return False
        b = self._boxes.get(sandbox_id)
        return bool(b and b["alive"])

    def exec(self, sandbox_id: str, cmd: str, cwd: str | None = None, timeout: float | None = None) -> dict[str, Any]:
        self._box(sandbox_id)
        head, _, rest = cmd.strip().partition(" ")
        if head == "echo":
            return {"exit_code": 0, "stdout": rest.strip("'\"") + "\n", "stderr": ""}
        if head in ("true", "false"):
            return {"exit_code": 0 if head == "true" else 1, "stdout": "", "stderr": ""}
        return {"exit_code": 127, "stdout": "", "stderr": f"mock: command not found: {head}\n"}

    def read_file(self, sandbox_id: str, path: str) -> bytes | None:
        return self._box(sandbox_id)["files"].get(self._norm(path))

    def write_file(self, sandbox_id: str, path: str, data: bytes | str) -> None:
        self._box(sandbox_id)["files"][self._norm(path)] = data.encode() if isinstance(data, str) else bytes(data)

    def delete_file(self, sandbox_id: str, path: str) -> None:
        self._box(sandbox_id)["files"].pop(self._norm(path), None)

    def list_dir(self, sandbox_id: str, path: str) -> list[dict[str, Any]]:
        files = self._box(sandbox_id)["files"]
        d = self._norm(path)
        prefix = "/" if d == "/" else d + "/"
        seen: dict[str, dict[str, Any]] = {}
        for p, data in files.items():
            if not p.startswith(prefix):
                continue
            first, _, more = p[len(prefix):].partition("/")
            if more:
                seen[first] = {"name": first, "path": prefix + first, "type": "dir"}
            elif first not in seen:
                seen[first] = {"name": first, "path": prefix + first, "type": "file", "size": len(data)}
        return sorted(seen.values(), key=lambda e: e["name"])

    def snapshot_workspace(self, sandbox_id: str, path: str) -> dict[str, Any]:
        return snapshot_via_files(self, sandbox_id, self._norm(path))

    def restore_workspace(self, sandbox_id: str, path: str, snap: dict[str, Any]) -> None:
        restore_via_files(self, sandbox_id, self._norm(path), snap)

    def destroy(self, sandbox_id: str) -> None:
        self._gate()
        self._boxes.pop(sandbox_id, None)


class LocalAdapter:
    """Each sandbox is a directory; commands run as child processes. Not an isolation boundary."""

    provider = "local"

    def __init__(self, root: str | None = None) -> None:
        self.root = Path(root or Path(tempfile.gettempdir()) / "hennesey-sandboxes").resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def _dir(self, sid: str) -> Path:
        if not sid or any(c not in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-" for c in sid):
            raise NotFound(f"Invalid sandbox id {sid}")
        return self.root / sid

    def _meta_path(self, sid: str) -> Path:
        return self._dir(sid) / ".hennesey-sandbox.json"

    def _meta(self, sid: str) -> dict[str, Any] | None:
        try:
            return json.loads(self._meta_path(sid).read_text())
        except (OSError, ValueError):
            return None

    def _write_meta(self, m: dict[str, Any]) -> None:
        self._meta_path(m["id"]).write_text(json.dumps(m, indent=2))

    def _alive_meta(self, sid: str) -> dict[str, Any]:
        m = self._meta(sid)
        if not m:
            raise NotFound(f"Sandbox {sid} not found under {self.root}")
        if m.get("state") == "dead":
            raise ProviderUnavailable(f"Sandbox {sid} is dead")
        return m

    def fs_path(self, sid: str, p: str) -> Path:
        base = self._dir(sid).resolve()
        full = (base / p.lstrip("/")).resolve()
        if full != base and base not in full.parents:
            raise NotFound(f"Path {p} escapes sandbox {sid}")
        return full

    def kill(self, sandbox_id: str) -> None:
        m = self._meta(sandbox_id)
        if m:
            m["state"] = "dead"
            self._write_meta(m)

    def create(self, workspace_path: str | None = None, sandbox_id: str | None = None) -> dict[str, Any]:
        sid = sandbox_id or _new_id("sbx")
        ws = workspace_path or "/workspace"
        self.fs_path(sid, ws).mkdir(parents=True, exist_ok=True)
        self._write_meta({"id": sid, "state": "running", "workspacePath": ws, "pids": [], "created_at": _now()})
        return {"id": sid, "provider": "local", "workspace_path": ws}

    def pause(self, sandbox_id: str) -> dict[str, Any]:
        m = self._alive_meta(sandbox_id)
        snap = self.snapshot_workspace(sandbox_id, m.get("workspacePath", "/workspace"))
        ref = _new_id("lsnap")
        d = self.root / ".snapshots"
        d.mkdir(exist_ok=True)
        (d / f"{ref}.tar.gz").write_bytes(snap["data"])
        (d / f"{ref}.json").write_text(json.dumps(snap["manifest"]))
        m["state"] = "paused"
        self._write_meta(m)
        return {"provider": "local", "ref": ref, "created_at": _now(), "sandbox_id": sandbox_id}

    def resume(self, sandbox_id: str, snap: dict[str, Any]) -> None:
        d = self.root / ".snapshots"
        m = self._meta(sandbox_id)
        if m is None:
            self.create(sandbox_id=sandbox_id)
            m = self._meta(sandbox_id) or {}
        m["state"] = "running"
        self._write_meta(m)
        self.restore_workspace(sandbox_id, m.get("workspacePath", "/workspace"), {
            "manifest": json.loads((d / f"{snap['ref']}.json").read_text()),
            "data": (d / f"{snap['ref']}.tar.gz").read_bytes(),
        })

    def get_state(self, sandbox_id: str) -> dict[str, Any]:
        self._alive_meta(sandbox_id)
        return {"open_files": [], "running_pids": [], "browser_sessions": []}

    def is_alive(self, sandbox_id: str) -> bool:
        m = self._meta(sandbox_id)
        return bool(m and m.get("state") == "running" and self._dir(sandbox_id).exists())

    def exec(self, sandbox_id: str, cmd: str, cwd: str | None = None, timeout: float | None = None) -> dict[str, Any]:
        m = self._alive_meta(sandbox_id)
        workdir = self.fs_path(sandbox_id, cwd or m.get("workspacePath", "/workspace"))
        workdir.mkdir(parents=True, exist_ok=True)
        r = subprocess.run(cmd, shell=True, cwd=workdir, capture_output=True, text=True, timeout=timeout)
        return {"exit_code": r.returncode, "stdout": r.stdout, "stderr": r.stderr}

    def read_file(self, sandbox_id: str, path: str) -> bytes | None:
        self._alive_meta(sandbox_id)
        p = self.fs_path(sandbox_id, path)
        return p.read_bytes() if p.is_file() else None

    def write_file(self, sandbox_id: str, path: str, data: bytes | str) -> None:
        self._alive_meta(sandbox_id)
        p = self.fs_path(sandbox_id, path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data.encode() if isinstance(data, str) else bytes(data))

    def delete_file(self, sandbox_id: str, path: str) -> None:
        self._alive_meta(sandbox_id)
        p = self.fs_path(sandbox_id, path)
        if p.is_file():
            p.unlink()

    def list_dir(self, sandbox_id: str, path: str) -> list[dict[str, Any]]:
        self._alive_meta(sandbox_id)
        p = self.fs_path(sandbox_id, path)
        if not p.is_dir():
            return []
        base = path.rstrip("/")
        out = []
        for child in sorted(p.iterdir(), key=lambda c: c.name):
            out.append({"name": child.name, "path": f"{base}/{child.name}", "type": "dir" if child.is_dir() else "file"})
        return out

    def snapshot_workspace(self, sandbox_id: str, path: str) -> dict[str, Any]:
        self._alive_meta(sandbox_id)
        return snapshot_via_files(self, sandbox_id, path)

    def restore_workspace(self, sandbox_id: str, path: str, snap: dict[str, Any]) -> None:
        self._alive_meta(sandbox_id)
        self.fs_path(sandbox_id, path).mkdir(parents=True, exist_ok=True)
        restore_via_files(self, sandbox_id, path, snap)

    def destroy(self, sandbox_id: str) -> None:
        shutil.rmtree(self._dir(sandbox_id), ignore_errors=True)


def create_adapter(provider: str, config: dict[str, Any] | None = None) -> Any:
    config = config or {}
    if provider == "mock":
        return MockAdapter()
    if provider == "local":
        return LocalAdapter(root=config.get("root"))
    raise ProviderUnavailable(
        f"The Python SDK has built-in adapters for 'local' and 'mock'. For '{provider}', pass your own adapter "
        "object implementing hennesey.adapters.SandboxAdapter (see docs)."
    )


__all__ = ["SandboxAdapter", "MockAdapter", "LocalAdapter", "create_adapter", "snapshot_via_files", "restore_via_files"]
