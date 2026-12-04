"""Starts a local Hennesey control plane (the same one `hennesey dev` runs) for the test session."""
from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

ROOT = Path(os.environ.get("HENNESEY_REPO_ROOT") or Path(__file__).resolve().parents[3])
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from hennesey import Hennesey  # noqa: E402


def _free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


@pytest.fixture(scope="session")
def control_plane():
    port = _free_port()
    dist = ROOT / "packages" / "cli" / "dist" / "bin.js"
    if os.environ.get("HENNESEY_PY_USE_DIST") and dist.exists():
        cmd = ["node", str(dist), "dev", "--memory", "--port", str(port)]
    else:
        cmd = ["node", "--conditions=hennesey-src", "--import", "tsx", str(ROOT / "packages" / "cli" / "src" / "bin.ts"), "dev", "--memory", "--port", str(port)]
    env = {k: v for k, v in os.environ.items() if k not in ("HENNESEY_URL", "HENNESEY_API_KEY")}
    proc = subprocess.Popen(cmd, cwd=str(ROOT), env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            shell=False, **({"creationflags": 0x08000000} if os.name == "nt" else {}))
    url = f"http://127.0.0.1:{port}"
    for _ in range(240):
        try:
            with urllib.request.urlopen(f"{url}/v1/health", timeout=2) as r:
                if json.loads(r.read())["ok"]:
                    break
        except Exception:  # noqa: BLE001
            if proc.poll() is not None:
                raise RuntimeError(f"control plane exited: {proc.stdout.read().decode(errors='replace') if proc.stdout else ''}")
            time.sleep(0.25)
    else:
        proc.kill()
        raise RuntimeError("control plane did not become healthy")
    yield {"url": url, "api_key": "hk_local_dev_key_not_secret"}
    proc.kill()


@pytest.fixture()
def hn_factory(control_plane):
    def make(**kw):
        return Hennesey(url=control_plane["url"], api_key=control_plane["api_key"], config=False, poll_interval=0.1, **kw)
    return make


FAST = {"ttl_ms": 1500, "heartbeat_interval_ms": 300, "transfer_grace_period_ms": 8000}


@pytest.fixture()
def payments():
    """Fake payment provider that honours Idempotency-Key."""
    charges: dict[str, dict] = {}

    class H(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
            key = self.headers.get("Idempotency-Key", "")
            if key not in charges:
                charges[key] = {"id": f"ch_{len(charges) + 1}", "amount": body.get("amount")}
            out = json.dumps(charges[key]).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)

        def log_message(self, *a):  # noqa: ANN002
            pass

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    yield {"url": f"http://127.0.0.1:{srv.server_address[1]}/charges", "charges": charges}
    srv.shutdown()


def spawn_worker(script: str, env: dict[str, str]) -> subprocess.Popen:
    return subprocess.Popen([sys.executable, str(Path(__file__).parent / "workers" / script)], env={**os.environ, **env},
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


def wait_line(proc: subprocess.Popen, prefix: str, timeout: float = 30) -> str:
    deadline = time.time() + timeout
    assert proc.stdout is not None
    while time.time() < deadline:
        line = proc.stdout.readline()
        if line.startswith(prefix):
            return line.strip()
        if not line and proc.poll() is not None:
            raise RuntimeError(f"worker exited before printing {prefix}: {proc.stderr.read() if proc.stderr else ''}")
    raise TimeoutError(prefix)
