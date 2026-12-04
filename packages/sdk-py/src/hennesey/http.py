"""Thin JSON-over-HTTP client for the control plane (stdlib only)."""
from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from .errors import ProviderUnavailable, error_from_json


class HttpClient:
    def __init__(self, url: str, api_key: str, timeout: float = 30.0):
        self.base_url = url.rstrip("/")
        self.api_key = api_key
        self.timeout = timeout

    def _url(self, path: str, query: dict[str, Any] | None = None) -> str:
        url = path if path.startswith("http") else f"{self.base_url}{path}"
        q = {k: v for k, v in (query or {}).items() if v is not None}
        return f"{url}?{urllib.parse.urlencode(q)}" if q else url

    def request(self, method: str, path: str, body: Any = None, *, query: dict[str, Any] | None = None,
                fence: dict[str, Any] | None = None, raw: bytes | None = None, retries: int | None = None) -> Any:
        headers = {"authorization": f"Bearer {self.api_key}"}
        data: bytes | None = None
        if raw is not None:
            headers["content-type"] = "application/octet-stream"
            data = raw
        elif body is not None:
            headers["content-type"] = "application/json"
            data = json.dumps(body).encode()
        if fence:
            headers["x-hennesey-lease-id"] = fence["lease_id"]
            headers["x-hennesey-worker-id"] = fence["worker_id"]
            headers["x-hennesey-lease-version"] = str(fence["version"])
        attempts = (3 if method == "GET" else 0) if retries is None else retries
        for attempt in range(attempts + 1):
            req = urllib.request.Request(self._url(path, query), data=data, headers=headers, method=method)
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as res:
                    text = res.read().decode() or "{}"
                    return json.loads(text)
            except urllib.error.HTTPError as e:
                text = e.read().decode() or "{}"
                if e.code in (502, 503, 504) and attempt < attempts:
                    time.sleep(0.1 * 2 ** attempt)
                    continue
                try:
                    parsed = json.loads(text)
                except ValueError:
                    parsed = {"error": {"code": "InternalError", "message": f"Non-JSON response (HTTP {e.code}): {text[:200]}"}}
                raise error_from_json(parsed, e.code) from None
            except (urllib.error.URLError, ConnectionError, TimeoutError) as e:
                if attempt < attempts:
                    time.sleep(0.1 * 2 ** attempt)
                    continue
                raise ProviderUnavailable(
                    f"Cannot reach the Hennesey control plane at {self.base_url}: {e}. Is it running? (try: hennesey dev)",
                    {"url": self.base_url},
                ) from None
        raise ProviderUnavailable("unreachable")  # pragma: no cover

    def bytes(self, method: str, url: str, body: bytes | None = None, headers: dict[str, str] | None = None) -> bytes:
        h = dict(headers or {})
        control_plane = url.startswith("/")
        if control_plane:
            h["authorization"] = f"Bearer {self.api_key}"
        if body is not None and "content-type" not in h:
            h["content-type"] = "application/gzip"
        req = urllib.request.Request(f"{self.base_url}{url}" if control_plane else url, data=body, headers=h, method=method)
        try:
            with urllib.request.urlopen(req, timeout=max(self.timeout, 120)) as res:
                return res.read()
        except urllib.error.HTTPError as e:
            text = e.read().decode(errors="replace")
            try:
                parsed = json.loads(text)
            except ValueError:
                parsed = {"error": {"code": "ProviderUnavailable", "message": f"Blob transfer failed (HTTP {e.code})"}}
            raise error_from_json(parsed, e.code) from None
