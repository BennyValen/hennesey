"""The Hennesey Python SDK. Same API surface as the TypeScript SDK (snake_case)."""
from __future__ import annotations


import json
import os
import socket
import sys
import threading
import time
import urllib.request
from typing import Any, Callable

from .adapters import create_adapter
from .config import load_config, resolve_config
from .errors import (
    ApprovalDenied,
    ApprovalExpired,
    AuthorityRevoked,
    HenneseyError,
    IdempotencyConflict,
    LeaseConflict,
    LeaseLost,
    LeaseNotFound,
    OutcomeUnknown,
    ProviderUnavailable,
    ResourceLocked,
    ValidationError,
    WriteConflict,
    is_uncertain,
)
from .http import HttpClient
from .merge import three_way_merge
from .portable import sha256_hex

Json = Any


def _new_id(prefix: str) -> str:
    return f"{prefix}_{int(time.time() * 1000):x}{os.urandom(8).hex()}"


def default_workspace_path(provider: str) -> str:
    return {"e2b": "/home/user/workspace", "fly": "/home/sprite/workspace"}.get(provider, "/workspace")


# ---------------------------------------------------------------- reconcilers

def _prev_hash(p: dict[str, Any]) -> str | None:
    return (p.get("$observed") or {}).get("previous_sha256", p.get("previous_sha256"))


def fs_write_reconciler(entry: dict[str, Any], run: "Run") -> dict[str, Any]:
    p = entry["params"]
    data = run.adapter.read_file(run.sandbox_id, p.get("sandbox_path") or p["path"])
    h = sha256_hex(data) if data is not None else None
    if h and h == p.get("sha256"):
        return {"result": "happened", "outcome": {"path": p["path"], "sha256": h}, "note": "file has exactly the intended content"}
    if h == _prev_hash(p):
        return {"result": "not_happened", "note": "file still has its previous content"}
    return {"result": "cannot_tell", "note": "file has unexpected content"}


def fs_delete_reconciler(entry: dict[str, Any], run: "Run") -> dict[str, Any]:
    p = entry["params"]
    data = run.adapter.read_file(run.sandbox_id, p.get("sandbox_path") or p["path"])
    if data is None:
        return {"result": "happened", "note": "file no longer exists"}
    if _prev_hash(p) and sha256_hex(data) == _prev_hash(p):
        return {"result": "not_happened", "note": "file still exists unchanged"}
    return {"result": "cannot_tell", "note": "file exists with different content"}


def http_reconciler(entry: dict[str, Any], run: "Run") -> dict[str, Any]:
    p = entry["params"]
    key = p.get("idempotency_key") or entry.get("idempotency_key")
    if not key:
        return {"result": "cannot_tell", "note": "no idempotency key"}
    headers = {"content-type": "application/json", **(p.get("headers") or {}), p.get("idempotency_header") or "Idempotency-Key": key}
    if run.client.http_headers:
        headers.update(run.client.http_headers(p["url"]) or {})
    body = None if p.get("body") is None else json.dumps(p["body"]).encode()
    req = urllib.request.Request(p["url"], data=body, headers=headers, method=p.get("method") or "POST")
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            text = res.read().decode()
            try:
                parsed: Any = json.loads(text)
            except ValueError:
                parsed = text
            return {"result": "happened", "outcome": {"status": res.status, "body": parsed}, "note": f"re-sent with idempotency key {key}"}
    except Exception as e:  # noqa: BLE001
        return {"result": "cannot_tell", "note": f"re-send failed: {e}"}


BUILTIN_RECONCILERS: dict[str, Callable[[dict[str, Any], "Run"], dict[str, Any]]] = {
    "fs.write": fs_write_reconciler,
    "fs.delete": fs_delete_reconciler,
    "http": http_reconciler,
}


# ---------------------------------------------------------------- client

class Hennesey:
    """One per worker process.

    >>> hn = Hennesey()                      # reads hennesey.config.yaml + env
    >>> run = hn.start_run()
    >>> run.effect("charge", {"amount": 42}, charge_fn, idempotency_key="order-42")
    """

    def __init__(self, url: str | None = None, api_key: str | None = None, config: str | dict | bool | None = None,
                 adapter: Any = None, adapters: dict[str, Any] | None = None, failover_adapters: list[Any] | None = None,
                 worker_id: str | None = None, poll_interval: float = 1.0,
                 http_headers: Callable[[str], dict[str, str] | None] | None = None):
        if config is False:
            self.config = resolve_config({})
        elif isinstance(config, dict):
            self.config = resolve_config(config)
        else:
            self.config = load_config(config if isinstance(config, str) else None)
        self.http = HttpClient(url or self.config["control_plane"]["url"], api_key or self.config["control_plane"]["api_key"])
        self.worker_id = worker_id or f"{socket.gethostname().lower()}-py{os.getpid()}-{os.urandom(3).hex()}"
        self.poll_interval = poll_interval
        self.http_headers = http_headers
        self._adapters: dict[str, Any] = dict(adapters or {})
        self._default_adapter = adapter
        if adapter is not None:
            self._adapters[adapter.provider] = adapter
        self._failover = failover_adapters
        self._effects: dict[str, dict[str, Any]] = {}
        self._reconcilers = dict(BUILTIN_RECONCILERS)

    # adapters & registry
    def adapter_for(self, provider: str) -> Any:
        if provider not in self._adapters:
            self._adapters[provider] = create_adapter(provider, self.config["providers"].get(provider))
        return self._adapters[provider]

    @property
    def default_adapter(self) -> Any:
        return self._default_adapter or self.adapter_for(self.config["sandbox"]["provider"])

    def failover_adapters(self, current: Any) -> list[Any]:
        if self._failover is not None:
            return self._failover
        lst = [self.adapter_for(p) for p in self.config["failover"]["providers"]]
        return lst or [current]

    def workspace_path_for(self, provider: str) -> str:
        return self.config["sandbox"]["workspace_path"] or default_workspace_path(provider)

    def register_effect(self, name: str, compensate: Callable | None = None, reconcile: Callable | None = None,
                        irreversible: bool = False, effect_type: str | None = None) -> None:
        """Make compensation/reconciliation for an effect name available to every worker.

        Example::

            hn.register_effect("create-invoice", compensate=lambda e, out: billing.void(out["id"]))
        """
        self._effects[name] = {"compensate": compensate, "reconcile": reconcile, "irreversible": irreversible, "effect_type": effect_type}

    def effect_definition(self, name: str) -> dict[str, Any] | None:
        return self._effects.get(name)

    def register_reconciler(self, effect_type: str, fn: Callable[[dict[str, Any], "Run"], dict[str, Any]]) -> None:
        """Register a reconciler for a whole effect type.

        Example::

            hn.register_reconciler("http", lambda e: "happened" if provider.lookup(e["idempotency_key"]) else "not_happened")
        """
        self._reconcilers[effect_type] = fn

    def reconciler_for(self, effect_type: str) -> Callable | None:
        return self._reconcilers.get(effect_type)

    # runs
    def start_run(self, run_id: str | None = None, sandbox_id: str | None = None, adapter: Any = None,
                  lease: dict[str, int] | None = None, workspace_path: str | None = None) -> "Run":
        """Create a sandbox (or use an existing one) and acquire its lease; heartbeats run in the background.

        Example::

            run = hn.start_run()
            run.write_file("notes.md", "# plan")
            run.complete()
        """
        run_id = run_id or _new_id("run")
        adapter = adapter or self.default_adapter
        ws = workspace_path or self.workspace_path_for(adapter.provider)
        sandbox = {"id": sandbox_id, "provider": adapter.provider, "workspace_path": ws} if sandbox_id else adapter.create(workspace_path=ws)
        timings = {**self.config["lease"], **(lease or {})}
        res = self.http.request("POST", "/v1/leases", {
            "sandbox_id": sandbox["id"], "provider": adapter.provider, "worker_id": self.worker_id, "agent_run_id": run_id,
            "ttl_ms": timings["ttl_ms"], "heartbeat_interval_ms": timings["heartbeat_interval_ms"],
            "transfer_grace_period_ms": timings["transfer_grace_period_ms"],
        })
        run = Run(self, run_id, res["lease"], adapter, sandbox["id"], sandbox.get("workspace_path") or ws)
        run.start_heartbeat()
        return run

    def resume_run(self, run_id: str, wait: bool = True, timeout: float = 120.0, restore: str = "checkpoint",
                   workspace_path: str | None = None) -> "Run":
        """Take over a run whose worker died: claim, mark orphans unknown, restore checkpoint, reconcile.

        Example::

            run = hn.resume_run(run_id)
            print(run.resume_info)
        """
        deadline = time.time() + timeout
        while True:
            try:
                claimed = self.http.request("POST", "/v1/leases/claim", {"agent_run_id": run_id, "worker_id": self.worker_id})
                break
            except LeaseConflict as e:
                if not wait or time.time() > deadline:
                    raise
                exp = e.details.get("expires_at")
                delay = 0.5
                if exp:
                    from datetime import datetime
                    left = datetime.fromisoformat(exp.replace("Z", "+00:00")).timestamp() - time.time()
                    delay = min(max(left + 0.025, 0.05), 2.0)
                time.sleep(delay)
        lease = claimed["lease"]
        adapter = self.adapter_for(lease["provider"])
        run = Run(self, run_id, lease, adapter, lease["sandbox_id"], workspace_path or self.workspace_path_for(lease["provider"]))
        run.start_heartbeat()
        orphans = run.mark_orphans()
        try:
            alive = adapter.is_alive(lease["sandbox_id"])
        except Exception:  # noqa: BLE001
            alive = False
        failed_over = None
        restored = False
        if not alive:
            failed_over = run.failover(reason="sandbox not alive at resume")
            restored = failed_over["restored_from"] is not None
        elif restore == "checkpoint" and orphans.get("checkpoint"):
            restored = run.restore_checkpoint(orphans["checkpoint"]) is not None
        recovery = run.reconcile_unknown(orphans["marked_unknown"], orphans["partial_writes"], orphans.get("checkpoint"))
        run.resume_info = {
            "previous_owner": claimed["previous_owner"],
            "claimed_within_grace": claimed.get("claimed_within_grace", True),
            "checkpoint": orphans.get("checkpoint"),
            "restored": restored,
            "failed_over": failed_over,
            "recovery": recovery,
        }
        return run

    # coordination
    def queue(self, name: str) -> "TaskQueue":
        """A task queue with visibility timeouts.

        Example::

            hn.queue("builds").enqueue([{"payload": {"ref": "main"}}])
        """
        return TaskQueue(self.http, name)

    def inbox(self, agent_id: str) -> "Inbox":
        """An agent inbox (at-least-once messages).

        Example::

            hn.inbox("reviewer").send("builder", {"done": True})
        """
        return Inbox(self.http, agent_id)

    def fan_out(self, queue: str, items: list[dict[str, Any]], group_id: str | None = None, conflict_mode: str = "serialize") -> dict[str, Any]:
        """Fan tasks out as one group; overlapping write resources are serialized or rejected.

        Example::

            out = hn.fan_out("jobs", [{"payload": 1}, {"payload": 2}])
        """
        group_id = group_id or _new_id("grp")
        res = self.queue(queue).enqueue(items, group_id=group_id, conflict_mode=conflict_mode)
        return {"group_id": group_id, **res}

    def fan_in(self, queue: str, group_id: str, poll: float = 0.25, timeout: float = 300.0) -> list[Any]:
        """Wait for every task of a fan-out group and return their results in order.

        Example::

            results = hn.fan_in("jobs", out["group_id"], timeout=60)
        """
        deadline = time.time() + timeout
        while True:
            tasks = self.queue(queue).list(group_id=group_id)
            failed = [t for t in tasks if t["state"] in ("failed", "dead")]
            if failed:
                raise HenneseyError(f"{len(failed)} task(s) in group {group_id} failed", {"failed": [t["task_id"] for t in failed]})
            if tasks and all(t["state"] == "completed" for t in tasks):
                return [t["result"] for t in tasks]
            if time.time() > deadline:
                raise HenneseyError(f"fan_in timed out for group {group_id}")
            time.sleep(poll)

    # policies & approvals
    def sync_policies(self, policies: list | None = None, users: dict | None = None, webhook_url: str | None = None) -> Json:
        """Push approval policies (default: from hennesey.config.yaml).

        Example::

            hn.sync_policies([{"action": "deploy.production", "approvers": ["role:admin"], "quorum": 2}])
        """
        return self.http.request("PUT", "/v1/policies", {
            "policies": self.config["policies"] if policies is None else policies,
            "users": self.config["users"] if users is None else users,
            "webhook_url": webhook_url if webhook_url is not None else self.config["notifications"]["webhook_url"],
        })

    def list_approvals(self, state: str | None = None, run_id: str | None = None) -> list[dict[str, Any]]:
        """List approval requests.

        Example::

            pending = hn.list_approvals(state="pending")
        """
        return self.http.request("GET", "/v1/approvals", query={"state": state, "run_id": run_id})["approvals"]

    def _approver_http(self, approver_token: str) -> HttpClient:
        # An approver token (hka_..., hosted) or, on the local server, the local project key (hk_...),
        # which is the single local approver there. The hosted service refuses project-key votes.
        if not (str(approver_token).startswith("hka_") or str(approver_token).startswith("hk_")):
            raise ValidationError("Votes need an approver token (hka_...) from `hennesey approvers create`, or the project key on the local server; user ids are no longer accepted.")
        return HttpClient(self.http.base_url, approver_token)

    def approve(self, approval_id: str, approver_token: str, comment: str | None = None) -> dict[str, Any]:
        """Vote as the verified identity bound to ``approver_token``.

        Example::

            hn.approve(approval_id, os.environ["HENNESEY_APPROVER_TOKEN"], "checked")
        """
        return self._approver_http(approver_token).request("POST", f"/v1/approvals/{approval_id}/approve", {"comment": comment})["approval"]

    def deny(self, approval_id: str, approver_token: str, reason: str | None = None) -> dict[str, Any]:
        """Deny with an approver token; the run is halted and the policy compensation runs.

        Example::

            hn.deny(approval_id, os.environ["HENNESEY_APPROVER_TOKEN"], "not today")
        """
        return self._approver_http(approver_token).request("POST", f"/v1/approvals/{approval_id}/deny", {"reason": reason})["approval"]

    def revoke(self, approval_id: str, approver_token: str, reason: str | None = None) -> dict[str, Any]:
        """Revoke an approval (halts the run).

        Example::

            hn.revoke(approval_id, os.environ["HENNESEY_APPROVER_TOKEN"])
        """
        return self._approver_http(approver_token).request("POST", f"/v1/approvals/{approval_id}/revoke", {"reason": reason})["approval"]

    # admin (project key): approvers & API keys
    def create_approver(self, user_id: str, roles: list[str] | None = None, label: str | None = None, webhook_url: str | None = None) -> dict[str, Any]:
        """Issue an approver token bound to a user id and roles. Returns {"approver": ..., "token": "hka_..."} (token shown once).

        Example::

            token = hn.create_approver(user_id="alice", roles=["admin"])["token"]
        """
        return self.http.request("POST", "/v1/approvers", {"user_id": user_id, "roles": roles or [], "label": label, "webhook_url": webhook_url})

    def list_approvers(self) -> list[dict[str, Any]]:
        """List approvers (tokens are never shown again).

        Example::

            approvers = hn.list_approvers()
        """
        return self.http.request("GET", "/v1/approvers")["approvers"]

    def revoke_approver(self, approver_id: str) -> dict[str, Any]:
        """Revoke an approver token and their links.

        Example::

            hn.revoke_approver(approver_id)
        """
        return self.http.request("POST", f"/v1/approvers/{approver_id}/revoke", {})["approver"]

    def create_approval_link(self, approval_id: str, approver_id: str, decision: str) -> str:
        """A signed one-click link for one approver and decision.

        Example::

            url = hn.create_approval_link(approval_id, approver_id, "approve")
        """
        return self.http.request("POST", f"/v1/approvals/{approval_id}/links", {"approver_id": approver_id, "decision": decision})["url"]

    def list_keys(self) -> list[dict[str, Any]]:
        """List this project's API keys.

        Example::

            keys = hn.list_keys()
        """
        return self.http.request("GET", "/v1/keys")["keys"]

    def create_key(self, label: str | None = None) -> dict[str, Any]:
        """Create a new API key (shown once).

        Example::

            key = hn.create_key("ci")["key"]
        """
        return self.http.request("POST", "/v1/keys", {"label": label})

    def revoke_key(self, key_id_or_prefix: str) -> dict[str, Any]:
        """Revoke an API key.

        Example::

            hn.revoke_key(key_id)
        """
        return self.http.request("POST", f"/v1/keys/{key_id_or_prefix}/revoke", {})["key"]

    # inspection
    def health(self) -> Json:
        """Control plane health.

        Example::

            print(hn.health()["db"])
        """
        return self.http.request("GET", "/v1/health")

    def get_run(self, run_id: str) -> Json:
        """One run with its status.

        Example::

            run_view = hn.get_run(run_id)
        """
        return self.http.request("GET", f"/v1/runs/{run_id}")

    def journal(self, run_id: str, state: str | None = None) -> list[dict[str, Any]]:
        """A run's journal: every side effect and its state.

        Example::

            unknown = hn.journal(run_id, state="unknown")
        """
        return self.http.request("GET", "/v1/journal", query={"run_id": run_id, "state": state})["entries"]

    def audit(self, run_id: str | None = None) -> list[dict[str, Any]]:
        """The append-only audit trail.

        Example::

            events = hn.audit(run_id)
        """
        return self.http.request("GET", "/v1/audit", query={"run_id": run_id})["events"]

    def leases(self, run_id: str | None = None, sandbox_id: str | None = None, state: str | None = None) -> list[dict[str, Any]]:
        """List sandbox leases.

        Example::

            active = hn.leases(state="active")
        """
        return self.http.request("GET", "/v1/leases", query={"agent_run_id": run_id, "sandbox_id": sandbox_id, "state": state})["leases"]

    # snapshots
    def upload_snapshot(self, run_id: str | None, sandbox_id: str, provider: str, snap: dict[str, Any]) -> dict[str, Any]:
        res = self.http.request("POST", "/v1/snapshots", {"run_id": run_id, "sandbox_id": sandbox_id, "provider": provider,
                                                          "manifest": snap["manifest"], "size_bytes": len(snap["data"])})
        up = res["upload"]
        if up["url"].startswith("/"):
            return self.http.request("PUT", up["url"], raw=snap["data"])["snapshot"]
        self.http.bytes(up["method"], up["url"], body=snap["data"], headers=up.get("headers"))
        return self.http.request("POST", f"/v1/snapshots/{res['snapshot']['snapshot_id']}/complete", {"size_bytes": len(snap["data"])})["snapshot"]

    def download_snapshot(self, snapshot_id: str) -> dict[str, Any]:
        res = self.http.request("GET", f"/v1/snapshots/{snapshot_id}")
        data = self.http.bytes("GET", res["download"]["url"], headers=res["download"].get("headers"))
        return {"manifest": res["snapshot"]["manifest"], "data": data}


# ---------------------------------------------------------------- run

class Run:
    """One agent run holding a durable lease on one sandbox."""

    def __init__(self, client: Hennesey, run_id: str, lease: dict[str, Any], adapter: Any, sandbox_id: str, workspace_path: str):
        self.client = client
        self.http = client.http
        self.id = run_id
        self.worker_id = client.worker_id
        self.lease = lease
        self.adapter = adapter
        self.sandbox_id = sandbox_id
        self.workspace_path = workspace_path
        self.resume_info: dict[str, Any] | None = None
        self.faults: dict[str, Callable] = {}
        self.on_lease_lost: Callable[[HenneseyError], None] | None = None
        self._lost: HenneseyError | None = None
        self._halted: HenneseyError | None = None
        self._stop = threading.Event()
        self._frozen = False
        self._lock = threading.RLock()
        self._hb: threading.Thread | None = None
        self._inline_compensators: dict[str, Callable] = {}
        self._inflight = 0
        # What this process knows about its own effects, so a lost answer never leaves an entry stuck
        # in pending: "running", or a finished outcome whose recording may have been lost.
        self._local: dict[str, dict[str, Any]] = {}
        # Idempotency keys whose intent was sent but never answered: the function has not run for them.
        self._unanswered: set[str] = set()

    # basics
    @property
    def fence(self) -> dict[str, Any]:
        return {"lease_id": self.lease["lease_id"], "worker_id": self.worker_id, "version": self.lease["version"]}

    @property
    def is_lost(self) -> bool:
        return self._lost is not None

    @property
    def is_halted(self) -> bool:
        return self._halted is not None

    def assert_active(self) -> None:
        if self._lost:
            raise self._lost
        if self._halted:
            raise self._halted

    def _mark_lost(self, err: HenneseyError) -> None:
        if self._lost:
            return
        self._lost = err
        self._stop.set()
        if self.on_lease_lost:
            self.on_lease_lost(err)
        else:
            sys.stderr.write(f"\n!!! HENNESEY: LEASE LOST for run {self.id} (worker {self.worker_id}): {err.message}\n"
                             "!!! This worker must stop acting now; every further call will raise LeaseLost.\n\n")

    def call(self, method: str, path: str, body: Any = None, **kw: Any) -> Any:
        try:
            return self.http.request(method, path, body, fence=self.fence, **kw)
        except LeaseLost as e:
            self._mark_lost(e)
            raise
        except AuthorityRevoked as e:
            if not e.details.get("approval_id"):
                self._halted = self._halted or e
            raise

    # heartbeats
    def start_heartbeat(self) -> None:
        if self._hb:
            return

        def loop() -> None:
            while not self._stop.wait(self.lease["heartbeat_interval_ms"] / 1000):
                if self._frozen:
                    continue
                self.beat()

        self._hb = threading.Thread(target=loop, daemon=True, name=f"hennesey-heartbeat-{self.id}")
        self._hb.start()

    def beat(self) -> None:
        if self._lost:
            return
        # A heartbeat can still be in flight when failover moves the run to a new lease (or the run
        # ends). Its answer is about a lease we no longer use (found on a real E2B -> Sprites failover).
        lease_id = self.lease["lease_id"]

        def stale() -> bool:
            return self._stop.is_set() or self.lease["lease_id"] != lease_id

        try:
            res = self.http.request("POST", f"/v1/leases/{lease_id}/heartbeat",
                                    {"worker_id": self.worker_id, "version": self.lease["version"]}, retries=1)
            with self._lock:
                if not stale():
                    self.lease = res["lease"]
        except (LeaseLost, LeaseNotFound) as e:
            if stale():
                return
            self._mark_lost(e if isinstance(e, LeaseLost) else LeaseLost(e.message, e.details))
        except HenneseyError:
            from datetime import datetime
            if stale():
                return
            if time.time() >= datetime.fromisoformat(self.lease["owner"]["expires_at"].replace("Z", "+00:00")).timestamp():
                self._mark_lost(LeaseLost("Could not renew the lease before it expired"))

    def _freeze_for_test(self) -> None:
        """TEST HOOK: stop heartbeating (simulates a stalled process)."""
        self._frozen = True

    def _thaw_for_test(self) -> None:
        self._frozen = False

    # effects
    def effect(self, name: str, params: Any, fn: Callable[..., Any], idempotency_key: str | None = None,
               compensate: Callable | None = None, irreversible: bool | None = None, effect_type: str | None = None,
               approval_id: str | None = None) -> Any:
        """Run a side effect through the intent journal (intent -> execute -> outcome).

        Hennesey does not promise exactly-once execution of arbitrary actions: if this worker
        dies in between, the entry becomes ``unknown`` and a reconciler decides.

        Example::

            charge = run.effect("charge-card", order, lambda o: payments.charge(o),
                                idempotency_key=f"{order['id']}:charge")
        """
        self.assert_active()
        d = self.client.effect_definition(name) or {}
        again = lambda: self.effect(name, params, fn, idempotency_key, compensate, irreversible, effect_type, approval_id)  # noqa: E731
        self._inflight += 1
        try:
            try:
                res = self.call("POST", "/v1/journal", {
                    "run_id": self.id, "name": name, "effect_type": effect_type or d.get("effect_type") or "generic",
                    "params": params, "idempotency_key": idempotency_key,
                    "compensable": bool(compensate or d.get("compensate")),
                    "irreversible": bool(irreversible if irreversible is not None else d.get("irreversible")),
                    "approval_id": approval_id,
                })
            except Exception as e:
                # The intent may have been written even though no answer came back; the function has not run.
                if idempotency_key and (not isinstance(e, HenneseyError) or isinstance(e, ProviderUnavailable)):
                    self._unanswered.add(idempotency_key)
                raise
            entry = res["entry"]
            was_unanswered = bool(idempotency_key) and idempotency_key in self._unanswered
            self._unanswered.discard(idempotency_key or "")
            if res["existing"] and not res["retry"] and entry["state"] == "pending":
                mine = self._local.get(entry["entry_id"])
                if mine and mine["phase"] == "done":
                    # The function already ran here; only the recording of its outcome was lost.
                    return self._settle(entry, name, again, mine["state"], mine.get("outcome"), mine.get("error"))
                # Our own intent from this lease epoch whose answer never arrived: the function never ran.
                if (not mine and was_unanswered and entry.get("worker_id") == self.worker_id
                        and (entry.get("lease_version") or -1) >= self.lease["owner_since_version"]):
                    return self._execute(entry, name, params, fn, compensate, again)
            if res["existing"] and not res["retry"]:
                if entry["state"] == "confirmed":
                    return entry["outcome"]
                if entry["state"] == "unknown":
                    r = self.reconcile_entry(entry)
                    if r["result"] == "happened":
                        return r["entry"].get("outcome")
                    if r["result"] == "not_happened":
                        return self.effect(name, params, fn, idempotency_key, compensate, irreversible, effect_type, approval_id)
                    raise OutcomeUnknown(f'Outcome of "{name}" is unknown; a human was asked', {"entry_id": entry["entry_id"]})
                if entry["state"] == "pending":
                    raise OutcomeUnknown(f'"{name}" is already in flight or was left pending; run recover() first', {"entry_id": entry["entry_id"]})
                raise IdempotencyConflict(f"Idempotency key {idempotency_key} is in state {entry['state']}")
            if res["retry"] and (entry.get("attempts") or 1) > 1:
                # A retry of an effect that failed, or that a reconciler said did not happen. A frozen earlier
                # owner may have sent its request since then, so look again right before running.
                seen = self._look_before_retry(entry, name)
                if seen is not None:
                    return seen[0]
            return self._execute(entry, name, params, fn, compensate, again)
        finally:
            self._inflight -= 1

    def _look_before_retry(self, entry: dict[str, Any], name: str) -> tuple[Any] | None:
        """Ask the effect's reconciler, just before a retry, whether it happened after all. None: run it."""
        d = self.client.effect_definition(entry["name"]) or {}
        rec = d.get("reconcile") or self.client.reconciler_for(entry["effect_type"])
        if not rec:
            return None
        try:
            v = rec(entry, self)
        except Exception:  # noqa: BLE001 - the lookup failed: the retry runs as before
            return None
        verdict = {"result": v} if isinstance(v, str) else v
        if verdict.get("result") != "happened":
            return None
        outcome = verdict.get("outcome")
        self.call("POST", f"/v1/journal/{entry['entry_id']}/outcome", {"state": "confirmed", "outcome": outcome}, retries=3)
        return (outcome,)

    def _execute(self, entry: dict[str, Any], name: str, params: Any, fn: Callable[..., Any], compensate: Callable | None, again: Callable[[], Any]) -> Any:
        eid = entry["entry_id"]
        if compensate:
            self._inline_compensators[eid] = compensate
        self._local[eid] = {"phase": "running"}
        try:
            result = fn(params)
        except Exception as e:
            msg = f"{type(e).__name__}: {e}"
            if is_uncertain(e):
                self._local[eid] = {"phase": "done", "state": "unknown", "error": msg}
                return self._settle(entry, name, again, "unknown", None, msg)
            self._local[eid] = {"phase": "done", "state": "failed", "error": msg}
            try:
                self.call("POST", f"/v1/journal/{eid}/outcome", {"state": "failed", "error": msg}, retries=3)
                self._local.pop(eid, None)
            except LeaseLost:
                raise
            except HenneseyError:
                pass
            raise
        try:
            safe = json.loads(json.dumps(result))
        except (TypeError, ValueError):
            safe = {"note": "outcome was not JSON-serializable"}
        self._local[eid] = {"phase": "done", "state": "confirmed", "outcome": safe}
        if "after_execute" in self.faults:
            self.faults["after_execute"](entry)
        self.call("POST", f"/v1/journal/{eid}/outcome", {"state": "confirmed", "outcome": safe}, retries=3)
        self._local.pop(eid, None)
        return result

    def _settle(self, entry: dict[str, Any], name: str, again: Callable[[], Any], state: str, outcome: Any, error: str | None) -> Any:
        """Record an outcome this process already knows (again, if the first answer was lost)."""
        eid = entry["entry_id"]
        if state == "confirmed":
            self.call("POST", f"/v1/journal/{eid}/outcome", {"state": "confirmed", "outcome": outcome}, retries=3)
            self._local.pop(eid, None)
            return outcome
        if state == "failed":
            # The caller is retrying a failed effect: record the failure, then run it again.
            self.call("POST", f"/v1/journal/{eid}/outcome", {"state": "failed", "error": error}, retries=3)
            self._local.pop(eid, None)
            return again()
        # No answer came back, so nobody knows whether it happened: mark it unknown and ask its reconciler.
        marked = self.call("POST", f"/v1/journal/{eid}/outcome", {"state": "unknown", "error": error}, retries=3)["entry"]
        self._local.pop(eid, None)
        r = self.reconcile_entry(marked)
        if r["result"] == "happened":
            return r["entry"].get("outcome")
        if r["result"] == "not_happened":
            return again()
        raise OutcomeUnknown(f'Outcome of "{name}" is unknown and could not be reconciled automatically; a human was asked', {"entry_id": eid})

    def journaled(self, name: str | None = None, **opts: Any) -> Callable:
        """Decorator: every call of the function goes through the journal.

        ``idempotency_key`` may be a function of the call's params.

        Example::

            @run.journaled("send-email", idempotency_key=lambda p: p["to"])
            def send(p): ...
        """
        def deco(fn: Callable) -> Callable:
            def wrapper(params: Any = None) -> Any:
                o = dict(opts)
                if callable(o.get("idempotency_key")):
                    o["idempotency_key"] = o["idempotency_key"](params)
                return self.effect(name or fn.__name__, params, fn, **o)
            wrapper.__name__ = fn.__name__
            return wrapper
        return deco

    def http_effect(self, name: str, url: str, body: Any = None, idempotency_key: str = "", method: str = "POST",
                    headers: dict[str, str] | None = None, idempotency_header: str = "Idempotency-Key", **opts: Any) -> dict[str, Any]:
        """An HTTP call as an effect; the idempotency key is sent as Idempotency-Key so it can be re-sent safely.

        Example::

            res = run.http_effect("charge-card", url=PAYMENTS_URL, body={"amount": 4200}, idempotency_key="order-42")
        """
        params = {"url": url, "method": method, "headers": headers, "body": body, "idempotency_key": idempotency_key, "idempotency_header": idempotency_header}

        def send(_: Any) -> dict[str, Any]:
            h = {"content-type": "application/json", **(headers or {}), idempotency_header: idempotency_key}
            if self.client.http_headers:
                h.update(self.client.http_headers(url) or {})
            req = urllib.request.Request(url, data=None if body is None else json.dumps(body).encode(), headers=h, method=method)
            with urllib.request.urlopen(req, timeout=30) as res:
                text = res.read().decode()
                try:
                    parsed: Any = json.loads(text)
                except ValueError:
                    parsed = text
                return {"status": res.status, "body": parsed}

        return self.effect(name, params, send, idempotency_key=idempotency_key, effect_type="http", **opts)

    # sandbox helpers
    def _abs(self, path: str) -> str:
        return path if path.startswith("/") else f"{self.workspace_path}/{path}"

    def read_file(self, path: str) -> bytes | None:
        """Read a workspace file (bytes, or None).

        Example::

            data = run.read_file("data.csv")
        """
        self.assert_active()
        return self.adapter.read_file(self.sandbox_id, self._abs(path))

    def read_text(self, path: str) -> str | None:
        """Read a workspace text file (or None).

        Example::

            text = run.read_text("notes.md")
        """
        b = self.read_file(path)
        return None if b is None else b.decode()

    def write_file(self, path: str, data: bytes | str, idempotency_key: str | None = None, name: str | None = None) -> dict[str, Any]:
        """Write a file in the sandbox as a journaled, fenced effect.

        Example::

            run.write_file("report.txt", "quarterly numbers")
        """
        target = self._abs(path)
        raw = data.encode() if isinstance(data, str) else data
        prev = self.adapter.read_file(self.sandbox_id, target)
        sha = sha256_hex(raw)

        def undo(_entry: Any, *_: Any) -> None:
            if prev is None:
                self.adapter.delete_file(self.sandbox_id, target)
            else:
                self.adapter.write_file(self.sandbox_id, target, prev)

        def do(_: Any) -> dict[str, Any]:
            self.adapter.write_file(self.sandbox_id, target, raw)
            return {"path": target, "sha256": sha}

        return self.effect(name or f"write {path}", {"path": target, "sandbox_path": target, "sha256": sha, "size": len(raw),
                                                    "$observed": {"previous_sha256": sha256_hex(prev) if prev is not None else None}},
                           do, idempotency_key=idempotency_key, effect_type="fs.write", compensate=undo)

    def workspace(self, workspace_id: str = "default", agent_id: str | None = None, merge_policy: str | None = None,
                  resolver: Callable[..., str | None] | None = None) -> "Workspace":
        """A shared workspace: locks, versioned writes and a merge policy.

        Example::

            ws = run.workspace("repo", merge_policy="three-way-text-merge")
        """
        mp = merge_policy or (self.client.config["workspaces"].get(workspace_id) or {}).get("merge_policy")
        return Workspace(self, workspace_id, agent_id or self.worker_id, mp, resolver)

    # checkpoints
    def checkpoint(self, label: str, portable: bool = True) -> dict[str, Any]:
        """Upload a portable snapshot and record the journal position.

        Example::

            run.checkpoint("after-step-2")
        """
        self.assert_active()
        snap_id = None
        if portable:
            snap = self.adapter.snapshot_workspace(self.sandbox_id, self.workspace_path)
            snap_id = self.client.upload_snapshot(self.id, self.sandbox_id, self.adapter.provider, snap)["snapshot_id"]
        return self.call("POST", "/v1/checkpoints", {"run_id": self.id, "label": label, "portable_snapshot_id": snap_id})["checkpoint"]

    def latest_checkpoint(self) -> dict[str, Any] | None:
        """The newest checkpoint of this run.

        Example::

            cp = run.latest_checkpoint()
        """
        cps = self.http.request("GET", "/v1/checkpoints", query={"run_id": self.id})["checkpoints"]
        return cps[0] if cps else None

    def restore_checkpoint(self, cp: dict[str, Any] | None = None) -> dict[str, Any] | None:
        """Restore the workspace to a checkpoint.

        Example::

            run.restore_checkpoint("after-step-2")
        """
        cp = cp or self.latest_checkpoint()
        if not cp or not cp.get("portable_snapshot_id"):
            return None
        snap = self.client.download_snapshot(cp["portable_snapshot_id"])
        self.adapter.restore_workspace(self.sandbox_id, self.workspace_path, snap)
        rolled = []
        for e in self.http.request("GET", "/v1/journal", query={"run_id": self.id, "since_seq": cp["journal_seq"]})["entries"]:
            if e["effect_type"] not in ("fs.write", "fs.delete"):
                continue
            if e["state"] == "confirmed":
                self.call("POST", f"/v1/journal/{e['entry_id']}/compensated", {"result": "rolled back by checkpoint restore"})
                rolled.append(e["entry_id"])
            elif e["state"] == "unknown":
                self.call("POST", f"/v1/journal/{e['entry_id']}/reconcile", {"result": "not_happened", "note": f"rolled back by restoring {cp['label']}"})
                rolled.append(e["entry_id"])
        return {"checkpoint": cp, "rolled_back": rolled}

    # recovery
    def mark_orphans(self) -> dict[str, Any]:
        return self.call("POST", f"/v1/runs/{self.id}/recover", {})

    def reconcile_entry(self, entry: dict[str, Any]) -> dict[str, Any]:
        """Reconcile one entry with an unknown outcome.

        Example::

            result = run.reconcile_entry(entry)
        """
        d = self.client.effect_definition(entry["name"]) or {}
        rec = d.get("reconcile") or self.client.reconciler_for(entry["effect_type"])
        verdict = {"result": "cannot_tell", "note": "no reconciler for this effect type"}
        if rec:
            try:
                v = rec(entry, self)
                verdict = {"result": v} if isinstance(v, str) else v
            except Exception as e:  # noqa: BLE001
                verdict = {"result": "cannot_tell", "note": f"reconciler failed: {e}"}
        if verdict["result"] != "cannot_tell":
            res = self.call("POST", f"/v1/journal/{entry['entry_id']}/reconcile",
                            {"result": verdict["result"], "outcome": verdict.get("outcome"), "note": verdict.get("note")})
            return {"entry": res["entry"], "result": verdict["result"], "note": verdict.get("note")}
        ask = self.call("POST", "/v1/approvals", {
            "run_id": self.id, "action": f"hennesey.reconcile.{entry['name']}", "request_key": f"reconcile:{entry['entry_id']}",
            "context": {"question": f'Did "{entry["name"]}" actually happen? Approve = yes; deny = no.', "entry_id": entry["entry_id"],
                        "params": entry["params"], "reconciler_note": verdict.get("note")},
        })
        return {"entry": entry, "result": "cannot_tell", "note": verdict.get("note"), "approval_id": (ask.get("approval") or {}).get("approval_id")}

    def reconcile_unknown(self, marked: int = 0, partial: list | None = None, checkpoint: dict | None = None) -> dict[str, Any]:
        """Reconcile every entry with an unknown outcome.

        Example::

            report = run.reconcile_unknown()
        """
        report: dict[str, Any] = {"marked_unknown": marked, "reconciled": [], "still_unknown": [], "human_approvals": [],
                                  "partial_writes": partial or [], "checkpoint": checkpoint}
        for e in self.http.request("GET", "/v1/journal", query={"run_id": self.id, "state": "unknown"})["entries"]:
            r = self.reconcile_entry(e)
            if r["result"] == "cannot_tell":
                report["still_unknown"].append(r["entry"])
                if r.get("approval_id"):
                    report["human_approvals"].append(r["approval_id"])
            else:
                report["reconciled"].append(r)
        return report

    def recover(self) -> dict[str, Any]:
        """Recover after a takeover (resume_run does this for you).

        Example::

            report = run.recover()
        """
        o = self.mark_orphans()
        return self.reconcile_unknown(o["marked_unknown"], o["partial_writes"], o.get("checkpoint"))

    # compensation
    def compensate(self, scope: dict[str, Any] | None = None) -> dict[str, Any]:
        """Undo effects newest-first with their inverses (irreversible ones are skipped and flagged).

        Example::

            run.compensate({"since_checkpoint": "before-deploy"})
        """
        if self._lost:
            raise self._lost
        plan = self.call("POST", f"/v1/runs/{self.id}/compensation", {"scope": scope})
        report: dict[str, Any] = {"compensated": [], "failed": [], "irreversible": plan["irreversible"], "no_compensator": plan["no_compensator"], "unknown": plan["unknown"]}
        for entry in plan["to_compensate"]:
            fn = self._inline_compensators.get(entry["entry_id"]) or (self.client.effect_definition(entry["name"]) or {}).get("compensate")
            if not fn:
                self.call("POST", f"/v1/journal/{entry['entry_id']}/compensation-failed", {"error": "No compensator registered in this worker"})
                report["failed"].append({"entry": entry, "error": "no compensator"})
                continue
            try:
                fn(entry, entry.get("outcome"))
                report["compensated"].append(self.call("POST", f"/v1/journal/{entry['entry_id']}/compensated", {})["entry"])
            except LeaseLost:
                raise
            except Exception as e:  # noqa: BLE001
                self.call("POST", f"/v1/journal/{entry['entry_id']}/compensation-failed", {"error": str(e)})
                report["failed"].append({"entry": entry, "error": str(e)})
        self.call("POST", f"/v1/runs/{self.id}/compensation/done", {"compensated": [e["entry_id"] for e in report["compensated"]]})
        return report

    # approvals
    def request_approval(self, action: str, context: Any = None, request_key: str | None = None,
                         poll_interval: float | None = None, timeout: float | None = None, compensate_on_deny: bool = True) -> "ApprovalHandle":
        """Ask for approval without blocking; returns a handle.

        Example::

            handle = run.request_approval("deploy.production", {"version": "1.4.2"})
        """
        self.assert_active()
        res = self.call("POST", "/v1/approvals", {"run_id": self.id, "action": action, "context": context, "request_key": request_key})
        return ApprovalHandle(self, res.get("approval") if res["required"] else None, poll_interval or self.client.poll_interval, timeout, compensate_on_deny)

    def require_approval(self, action: str, context: Any = None, **kw: Any) -> dict[str, Any]:
        """Durably wait for approval. A new worker calling this with the same action/request_key resumes the wait.

        Example::

            run.require_approval("deploy.production", {"version": "1.4.2"})
        """
        return self.request_approval(action, context, **kw).wait()

    def _on_policy_halt(self, approval: dict[str, Any], compensate: bool) -> None:
        self._halted = self._halted or AuthorityRevoked(f"Run halted by policy: approval for {approval['action']} was {approval['state']}")
        deadline = time.time() + 30
        while self._inflight and time.time() < deadline:
            time.sleep(0.05)
        if not compensate or self._lost:
            return
        view = self.http.request("GET", f"/v1/runs/{self.id}")
        if view["run"]["compensation_status"] == "pending":
            self.compensate(view["run"].get("compensation_scope"))

    # failover
    def failover(self, adapter: Any = None, reason: str = "sandbox unavailable") -> dict[str, Any]:
        """Move the run to a new sandbox and restore the latest portable snapshot.

        Example::

            run.failover(reason="provider outage")
        """
        self.assert_active()
        candidates = [a for a in [adapter, *self.client.failover_adapters(self.adapter)] if a is not None] or [self.adapter]
        target, fresh, errors = None, None, []
        for a in candidates:
            try:
                fresh = a.create(workspace_path=self.client.workspace_path_for(a.provider))
                target = a
                break
            except Exception as e:  # noqa: BLE001
                errors.append(f"{a.provider}: {e}")
        if target is None or fresh is None:
            raise ProviderUnavailable(f"Failover failed: {'; '.join(errors)}")
        frm = {"sandbox_id": self.sandbox_id, "provider": self.adapter.provider}
        with self._lock:  # no heartbeat may swap self.lease between reading the version and switching leases
            res = self.call("POST", f"/v1/leases/{self.lease['lease_id']}/failover", {
                "worker_id": self.worker_id, "version": self.lease["version"], "sandbox_id": fresh["id"], "provider": target.provider, "reason": reason})
            self.lease, self.adapter, self.sandbox_id = res["lease"], target, fresh["id"]
        self.workspace_path = fresh.get("workspace_path") or self.workspace_path
        restored = self.restore_checkpoint()
        return {"from": frm, "to": {"sandbox_id": fresh["id"], "provider": target.provider}, "restored_from": restored["checkpoint"] if restored else None}

    # lifecycle
    def release(self, reason: str | None = None) -> None:
        self._stop.set()
        if self._lost:
            return
        self.call("POST", f"/v1/leases/{self.lease['lease_id']}/release", {"worker_id": self.worker_id, "version": self.lease["version"], "reason": reason})

    def complete(self, status: str = "completed") -> None:
        """Finish the run and release the lease.

        Example::

            run.complete()
        """
        self.assert_active()
        self.call("POST", f"/v1/runs/{self.id}/complete", {"status": status})
        self.release(f"run {status}")

    def stop(self) -> None:
        self._stop.set()


class ApprovalHandle:
    def __init__(self, run: Run, approval: dict[str, Any] | None, poll: float, timeout: float | None, compensate: bool):
        self.run, self.approval, self.poll, self.timeout, self.compensate = run, approval, poll, timeout, compensate
        self.required = approval is not None

    @property
    def id(self) -> str | None:
        return self.approval["approval_id"] if self.approval else None

    def status(self) -> dict[str, Any] | None:
        if self.approval:
            self.approval = self.run.http.request("GET", f"/v1/approvals/{self.approval['approval_id']}")["approval"]
        return self.approval

    def wait(self) -> dict[str, Any]:
        if not self.approval:
            return {"required": False, "approval_id": None, "approval": None}
        deadline = time.time() + self.timeout if self.timeout else None
        while True:
            if self.run.is_lost:
                raise LeaseLost("Lease lost while waiting for approval")
            a = self.status()
            assert a is not None
            if a["state"] == "approved":
                return {"required": True, "approval_id": a["approval_id"], "approval": a}
            if a["state"] != "pending":
                self.run._on_policy_halt(a, self.compensate)
                if a["state"] == "expired":
                    raise ApprovalExpired(f"Approval for {a['action']} expired", {"approval_id": a["approval_id"]})
                if a["state"] == "revoked":
                    raise AuthorityRevoked(f"Approval for {a['action']} was revoked", {"approval_id": a["approval_id"]})
                raise ApprovalDenied(f"Approval for {a['action']} was denied", {"approval_id": a["approval_id"]})
            if deadline and time.time() > deadline:
                raise ApprovalExpired(f"Gave up waiting for approval of {a['action']}", {"approval_id": a["approval_id"], "still_pending": True})
            time.sleep(self.poll)


# ---------------------------------------------------------------- workspace

class Workspace:
    def __init__(self, run: Run, workspace_id: str, agent_id: str, merge_policy: str | None, resolver: Callable | None):
        self.run, self.id, self.agent_id, self._resolver = run, workspace_id, agent_id, resolver
        self._want_policy = merge_policy
        self._policy: str | None = None
        self._read_versions: dict[str, int] = {}

    def _path(self, rel: str) -> str:
        return f"{self.run.workspace_path.rstrip('/')}/{rel.lstrip('/')}"

    def policy(self) -> str:
        if self._policy is None:
            http = self.run.http
            if self._want_policy:
                ws = http.request("PUT", f"/v1/workspaces/{self.id}", {"merge_policy": self._want_policy, "sandbox_id": self.run.sandbox_id})["workspace"]
            else:
                try:
                    ws = http.request("GET", f"/v1/workspaces/{self.id}")["workspace"]
                except HenneseyError:
                    ws = http.request("PUT", f"/v1/workspaces/{self.id}", {"merge_policy": "block-and-notify"})["workspace"]
            self._policy = ws["merge_policy"]
        return self._policy

    def lock(self, pattern: str, mode: str = "write", wait: float = 0.0) -> dict[str, Any]:
        """Take a read or write lock on a path or glob.

        Example::

            ws.lock("src/**", "write")
        """
        self.policy()
        deadline = time.time() + wait
        while True:
            try:
                return self.run.call("POST", f"/v1/workspaces/{self.id}/locks", {"agent_id": self.agent_id, "pattern": pattern, "mode": mode})["lock"]
            except ResourceLocked:
                if time.time() >= deadline:
                    raise
                time.sleep(0.2)

    def release_lock(self, lock: dict[str, Any]) -> None:
        self.run.http.request("POST", f"/v1/workspaces/{self.id}/locks/{lock['lock_id']}/release", {"agent_id": self.agent_id})

    def locks(self) -> dict[str, Any]:
        return self.run.http.request("GET", f"/v1/workspaces/{self.id}/locks")

    def version(self, path: str) -> int:
        f = self.run.http.request("GET", f"/v1/workspaces/{self.id}/files", query={"path": path})["file"]
        return f["version"] if f else 0

    def read(self, path: str) -> dict[str, Any]:
        """Read a file and remember its version.

        Example::

            text = ws.read("README.md")
        """
        self.run.assert_active()
        data = self.run.adapter.read_file(self.run.sandbox_id, self._path(path))
        v = self.version(path)
        self._read_versions[path] = v
        return {"content": None if data is None else data.decode(), "version": v}

    def _stored(self, path: str, version: int) -> str | None:
        if version == 0:
            return ""
        try:
            return self.run.http.request("GET", f"/v1/workspaces/{self.id}/files/content", query={"path": path, "version": version})["content"]
        except HenneseyError:
            return None

    def _commit(self, path: str, content: str, base: int, force: bool) -> dict[str, Any]:
        target = self._path(path)
        raw = content.encode()
        sha = sha256_hex(raw)
        prev = self.run.adapter.read_file(self.run.sandbox_id, target)

        def do(_: Any) -> dict[str, Any]:
            f = self.run.call("POST", f"/v1/workspaces/{self.id}/files", {"path": path, "base_version": base, "content_hash": sha,
                                                                        "content": content, "agent_id": self.agent_id, "force": force})["file"]
            self.run.adapter.write_file(self.run.sandbox_id, target, raw)
            return {"path": path, "version": f["version"], "sha256": sha}

        return self.run.effect(f"workspace write {path}", {"workspace_id": self.id, "path": path, "sandbox_path": target, "sha256": sha,
                                                           "base_version": base, "$observed": {"previous_sha256": sha256_hex(prev) if prev is not None else None}},
                               do, effect_type="fs.write")

    def write(self, path: str, content: str, base_version: int | None = None, max_merge_attempts: int = 3) -> dict[str, Any]:
        """Write a file based on the version you read; on conflict the merge policy decides.

        Example::

            ws.write("README.md", updated)
        """
        policy = self.policy()
        base = base_version if base_version is not None else self._read_versions.get(path, 0)
        ours, merged = content, False
        for attempt in range(max_merge_attempts + 1):
            try:
                r = self._commit(path, ours, base, policy == "last-write-wins")
                self._read_versions[path] = r["version"]
                return {**r, "merged": merged}
            except WriteConflict as e:
                current = int(e.details.get("current_version") or 0)
                if policy == "block-and-notify" or attempt >= max_merge_attempts:
                    other = e.details.get("updated_by")
                    if other and other != self.agent_id:
                        try:
                            self.run.http.request("POST", "/v1/messages", {"to": other, "from": self.agent_id, "run_id": self.run.id, "body": {
                                "type": "write_conflict", "workspace_id": self.id, "path": path, "base_version": base,
                                "current_version": current, "from_agent": self.agent_id}})
                        except HenneseyError:
                            pass
                    raise
                base_text, theirs = self._stored(path, base), self._stored(path, current)
                if theirs is None:
                    data = self.run.adapter.read_file(self.run.sandbox_id, self._path(path))
                    theirs = "" if data is None else data.decode()
                if policy == "three-way-text-merge":
                    if base_text is None:
                        raise
                    clean, text, n = three_way_merge(base_text, ours, theirs)
                    if not clean:
                        raise WriteConflict(f"{path}: three-way merge has {n} conflict(s)", {**e.details, "merged_with_conflicts": text, "conflicts": n}) from None
                    ours = text
                elif policy == "custom":
                    if not self._resolver:
                        raise
                    resolved = self._resolver(path=path, base=base_text or "", ours=ours, theirs=theirs, base_version=base, current_version=current)
                    if resolved is None:
                        raise
                    ours = resolved
                base, merged = current, True
        raise WriteConflict(f"{path}: gave up merging")  # pragma: no cover


# ---------------------------------------------------------------- coordination

class TaskQueue:
    def __init__(self, http: HttpClient, name: str):
        self.http, self.name = http, name

    def enqueue(self, tasks: list[dict[str, Any]] | dict[str, Any], group_id: str | None = None, conflict_mode: str = "serialize") -> dict[str, Any]:
        """Add tasks to the queue.

        Example::

            q.enqueue([{"payload": 1}])
        """
        items = tasks if isinstance(tasks, list) else [tasks]
        return self.http.request("POST", f"/v1/queues/{self.name}/tasks", {"group_id": group_id, "conflict_mode": conflict_mode, "tasks": [
            {"payload": t.get("payload"), "resources": t.get("resources", []), "depends_on": t.get("depends_on", []),
             "max_attempts": t.get("max_attempts"), "task_id": t.get("task_id")} for t in items]})

    def claim(self, agent_id: str, visibility_timeout_ms: int = 30_000) -> dict[str, Any] | None:
        """Claim the next task.

        Example::

            task = q.claim("worker-1")
        """
        return self.http.request("POST", f"/v1/queues/{self.name}/claim", {"agent_id": agent_id, "visibility_timeout_ms": visibility_timeout_ms})["task"]

    def complete(self, task: dict[str, Any], result: Any = None) -> dict[str, Any]:
        return self.http.request("POST", f"/v1/tasks/{task['task_id']}/complete", {"agent_id": task["claimed_by"], "claim_token": task["claim_token"], "result": result})["task"]

    def fail(self, task: dict[str, Any], error: str, retry: bool = True) -> dict[str, Any]:
        return self.http.request("POST", f"/v1/tasks/{task['task_id']}/fail", {"agent_id": task["claimed_by"], "claim_token": task["claim_token"], "error": error, "retry": retry})["task"]

    def list(self, group_id: str | None = None, state: str | None = None) -> list[dict[str, Any]]:
        return self.http.request("GET", "/v1/tasks", query={"queue": self.name, "group_id": group_id, "state": state})["tasks"]

    def work(self, agent_id: str, handler: Callable[[dict[str, Any]], Any], max_tasks: int | None = None) -> int:
        """Claim one task and run a handler on it.

        Example::

            q.work("worker-1", lambda t: t["payload"] * 10)
        """
        done = 0
        while max_tasks is None or done < max_tasks:
            task = self.claim(agent_id)
            if not task:
                return done
            try:
                self.complete(task, handler(task))
            except Exception as e:  # noqa: BLE001
                self.fail(task, str(e))
            done += 1
        return done


class Inbox:
    def __init__(self, http: HttpClient, agent_id: str):
        self.http, self.agent_id = http, agent_id

    def send(self, to: str, body: Any, run_id: str | None = None) -> dict[str, Any]:
        """Send a message to another agent.

        Example::

            inbox.send("reviewer", {"pr": 42})
        """
        return self.http.request("POST", "/v1/messages", {"to": to, "from": self.agent_id, "body": body, "run_id": run_id})["message"]

    def receive(self, max: int = 10, visibility_timeout_ms: int = 30_000) -> list[dict[str, Any]]:  # noqa: A002
        """Receive messages (redelivered unless acked).

        Example::

            msgs = inbox.receive(visibility_timeout_ms=30000)
        """
        return self.http.request("POST", f"/v1/agents/{self.agent_id}/inbox/receive", {"max": max, "visibility_timeout_ms": visibility_timeout_ms})["messages"]

    def ack(self, message: dict[str, Any] | str) -> None:
        """Acknowledge a message.

        Example::

            inbox.ack(msgs[0])
        """
        mid = message if isinstance(message, str) else message["message_id"]
        self.http.request("POST", f"/v1/messages/{mid}/ack", {"agent_id": self.agent_id})



