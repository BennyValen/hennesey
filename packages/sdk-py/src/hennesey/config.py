"""Loads hennesey.config.yaml — the same file the TypeScript SDK and CLI use."""
from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any

CONFIG_FILENAME = "hennesey.config.yaml"
DEFAULT_LOCAL_URL = "http://127.0.0.1:7070"
DEFAULT_LOCAL_API_KEY = "hk_local_dev_key_not_secret"

_VAR = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}")
_UNITS = {"ms": 1, "s": 1000, "m": 60_000, "h": 3_600_000, "d": 86_400_000, "w": 604_800_000}


def interpolate(value: str, env: dict[str, str] | None = None) -> str:
    env = os.environ if env is None else env

    def sub(m: re.Match[str]) -> str:
        v = env.get(m.group(1))
        return v if v else (m.group(2) or "")

    return _VAR.sub(sub, value)


def _deep(v: Any, env: dict[str, str] | None) -> Any:
    if isinstance(v, str):
        return interpolate(v, env)
    if isinstance(v, list):
        return [_deep(x, env) for x in v]
    if isinstance(v, dict):
        return {k: _deep(x, env) for k, x in v.items()}
    return v


def parse_duration(v: Any, default: int) -> int:
    if v is None or v == "":
        return default
    if isinstance(v, (int, float)):
        return int(v)
    s = str(v).strip().lower()
    if s.isdigit():
        return int(s)
    total = 0
    matched = ""
    for num, unit in re.findall(r"(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)", s):
        total += float(num) * _UNITS[unit]
        matched += num + unit
    if not matched or matched != s.replace(" ", ""):
        raise ValueError(f'Invalid duration "{v}". Use forms like 30s, 15m, 1h, 2d.')
    return int(total)


def find_config(start: str | None = None) -> Path | None:
    d = Path(start or os.getcwd()).resolve()
    while True:
        p = d / CONFIG_FILENAME
        if p.exists():
            return p
        if d.parent == d:
            return None
        d = d.parent


def resolve_config(raw: dict[str, Any] | None, env: dict[str, str] | None = None, source: str | None = None) -> dict[str, Any]:
    env_map = os.environ if env is None else env
    r = _deep(raw or {}, env_map)
    cp = r.get("control_plane") or {}
    lease = r.get("lease") or {}
    sandbox = r.get("sandbox") or {}
    return {
        "source": source,
        "control_plane": {
            "url": env_map.get("HENNESEY_URL") or cp.get("url") or DEFAULT_LOCAL_URL,
            "api_key": env_map.get("HENNESEY_API_KEY") or cp.get("api_key") or DEFAULT_LOCAL_API_KEY,
        },
        "sandbox": {"provider": sandbox.get("provider", "local"), "workspace_path": sandbox.get("workspace_path") or None},
        "providers": r.get("providers") or {},
        "lease": {
            "ttl_ms": parse_duration(lease.get("ttl"), 20_000),
            "heartbeat_interval_ms": parse_duration(lease.get("heartbeat_interval"), 10_000),
            "transfer_grace_period_ms": parse_duration(lease.get("transfer_grace_period"), 30_000),
        },
        "workspaces": r.get("workspaces") or {},
        "policies": r.get("policies") or [],
        "users": r.get("users") or {},
        "notifications": {"webhook_url": (r.get("notifications") or {}).get("webhook_url") or None},
        "failover": {"providers": (r.get("failover") or {}).get("providers") or []},
    }


def load_config(path: str | None = None, env: dict[str, str] | None = None) -> dict[str, Any]:
    file = Path(path).resolve() if path else find_config()
    if not file:
        return resolve_config({}, env, None)
    import yaml  # PyYAML

    raw = yaml.safe_load(file.read_text(encoding="utf-8")) or {}
    return resolve_config(raw, env, str(file))
