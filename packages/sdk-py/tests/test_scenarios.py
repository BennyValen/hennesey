"""The Python SDK against a real local control plane: same scenarios as the TypeScript suite."""
from __future__ import annotations

import tempfile
import threading
import time

import pytest
from conftest import FAST, spawn_worker, wait_line

from hennesey import (
    ApprovalDenied,
    AuthorityRevoked,
    Forbidden,
    ValidationError,
    LeaseConflict,
    LeaseLost,
    LocalAdapter,
    MockAdapter,
    ResourceLocked,
    WriteConflict,
    three_way_merge,
)


def worker_env(cp, **kw):
    return {"HENNESEY_URL": cp["url"], "HENNESEY_API_KEY": cp["api_key"], **kw}


def test_concurrent_acquires_exactly_one_winner(hn_factory):
    adapter = MockAdapter()
    sbx = adapter.create()
    results: list = []

    def go(i):
        try:
            results.append(hn_factory(adapter=adapter, worker_id=f"py-racer-{i}").start_run(sandbox_id=sbx["id"], lease=FAST))
        except LeaseConflict as e:
            results.append(e)

    threads = [threading.Thread(target=go, args=(i,)) for i in range(20)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    winners = [r for r in results if not isinstance(r, Exception)]
    losers = [r for r in results if isinstance(r, LeaseConflict)]
    assert len(winners) == 1 and len(losers) == 19
    assert all(e.details.get("expires_at") for e in losers)
    winners[0].stop()


def test_crash_after_effect_before_record_is_reconciled_without_duplicate(control_plane, hn_factory, payments):
    root = tempfile.mkdtemp(prefix="hennesey-py-")
    run_id = f"py-crash-{time.time_ns()}"
    proc = spawn_worker("worker.py", worker_env(control_plane, RUN_ID=run_id, SANDBOX_ROOT=root, MODE="crash_after_charge", PAYMENTS_URL=payments["url"], WORKER_ID="py-a"))
    wait_line(proc, "EXECUTED_NOW_CRASHING")
    proc.wait(timeout=30)
    assert len(payments["charges"]) == 1
    hn = hn_factory(adapter=LocalAdapter(root=root), worker_id="py-b")
    run = hn.resume_run(run_id, restore="none")
    rec = run.resume_info["recovery"]
    assert rec["marked_unknown"] == 1
    assert [r["result"] for r in rec["reconciled"]] == ["happened"]
    again = run.http_effect("charge-card", url=payments["url"], body={"amount": 4200}, idempotency_key="py-order-42")
    assert again["body"]["id"] == "ch_1"
    assert len(payments["charges"]) == 1
    run.complete()


def test_worker_killed_mid_run_resumes_from_checkpoint(control_plane, hn_factory):
    root = tempfile.mkdtemp(prefix="hennesey-py-")
    run_id = f"py-job-{time.time_ns()}"
    proc = spawn_worker("worker.py", worker_env(control_plane, RUN_ID=run_id, SANDBOX_ROOT=root, MODE="job", WORKER_ID="py-a"))
    sandbox_id = wait_line(proc, "RUN_STARTED").split()[2]
    wait_line(proc, "STEP2_EXECUTED")
    proc.kill()
    proc.wait()
    adapter = LocalAdapter(root=root)
    assert adapter.read_file(sandbox_id, "/workspace/step2.txt") == b"two"
    run = hn_factory(adapter=adapter, worker_id="py-b").resume_run(run_id)
    info = run.resume_info
    assert info["previous_owner"] == "py-a" and info["claimed_within_grace"]
    assert info["checkpoint"]["label"] == "after-step-1" and info["restored"]
    assert adapter.read_file(sandbox_id, "/workspace/step2.txt") is None  # rolled back to the checkpoint
    run.write_file("step1.txt", "one", idempotency_key=f"{run_id}:step1")  # memoized
    run.write_file("step2.txt", "two", idempotency_key=f"{run_id}:step2")  # re-runs
    assert run.read_text("step2.txt") == "two"
    entries = {e["name"]: e for e in hn_factory().journal(run_id)}
    assert entries["write step1.txt"]["attempts"] == 1
    assert entries["write step2.txt"]["attempts"] == 2
    run.complete()


def test_zombie_worker_is_fenced(hn_factory):
    adapter = MockAdapter()
    a = hn_factory(adapter=adapter, worker_id="py-zombie").start_run(lease={"ttl_ms": 1000, "heartbeat_interval_ms": 250, "transfer_grace_period_ms": 5000})
    lost = []
    a.on_lease_lost = lost.append
    a._freeze_for_test()
    time.sleep(1.3)
    b = hn_factory(adapter=adapter, worker_id="py-rescuer").resume_run(a.id, restore="none")
    a._thaw_for_test()
    called = []
    with pytest.raises(LeaseLost):
        a.effect("send-email", {}, lambda p: called.append(1))
    assert called == [] and len(lost) == 1
    with pytest.raises(LeaseLost):
        a.write_file("x.txt", "no")
    with pytest.raises(LeaseLost):
        a.checkpoint("no")
    assert b.effect("real-work", {}, lambda p: "ok") == "ok"
    b.complete()


def test_workspace_conflicts_and_merge_policies(hn_factory):
    run = hn_factory(adapter=MockAdapter()).start_run(lease=FAST)
    ws_id = f"py-ws-{time.time_ns()}"
    a = run.workspace(ws_id, agent_id="a", merge_policy="three-way-text-merge")
    b = run.workspace(ws_id, agent_id="b")
    a.write("f.txt", "1\n2\n3\n")
    a.read("f.txt")
    b.read("f.txt")
    a.write("f.txt", "1a\n2\n3\n")
    r = b.write("f.txt", "1\n2\n3b\n")
    assert r["merged"] and run.read_text("f.txt") == "1a\n2\n3b\n"
    ws2 = f"py-ws2-{time.time_ns()}"
    x = run.workspace(ws2, agent_id="x", merge_policy="block-and-notify")
    y = run.workspace(ws2, agent_id="y")
    x.read("g")
    y.read("g")
    x.write("g", "x")
    with pytest.raises(WriteConflict):
        y.write("g", "y")
    assert hn_factory().inbox("x").receive()[0]["body"]["type"] == "write_conflict"
    x.lock("src/**", "write")
    with pytest.raises(ResourceLocked):
        y.lock("src/a.py", "read")
    assert three_way_merge("a\n", "b\n", "c\n")[0] is False
    run.stop()


def test_approval_denied_compensates_in_reverse_and_halts(control_plane, hn_factory):
    hn = hn_factory(adapter=MockAdapter())
    hn.sync_policies([{"action": "deploy.production", "approvers": ["role:admin"], "quorum": 1,
                       "on_deny": {"compensate": {"since_checkpoint": "before-deploy"}}}], {"alice": {"roles": ["admin"]}})
    undone: list[str] = []
    run = hn.start_run(lease=FAST)
    run.effect("before", {}, lambda p: 1, compensate=lambda e, o: undone.append("before"))
    run.checkpoint("before-deploy")
    handle = run.request_approval("deploy.production")
    for n in ["one", "two", "three"]:
        run.effect(n, {}, lambda p, n=n: n, compensate=lambda e, o, n=n: undone.append(n))
    # the local server has one approver: the project key (approver identities are hosted)
    hn.deny(handle.id, control_plane["api_key"], "no")
    with pytest.raises(ApprovalDenied):
        handle.wait()
    assert undone == ["three", "two", "one"]
    assert hn.get_run(run.id)["run"]["status"] == "halted_by_policy"
    with pytest.raises(AuthorityRevoked):
        run.effect("more", {}, lambda p: 1)
    run.stop()


def test_approval_wait_survives_worker_death(control_plane, hn_factory):
    root = tempfile.mkdtemp(prefix="hennesey-py-")
    run_id = f"py-appr-{time.time_ns()}"
    hn = hn_factory(adapter=LocalAdapter(root=root), worker_id="py-b")
    hn.sync_policies([{"action": "deploy.*", "approvers": ["role:admin"], "quorum": 1}], {"alice": {"roles": ["admin"]}})
    proc = spawn_worker("worker.py", worker_env(control_plane, RUN_ID=run_id, SANDBOX_ROOT=root, MODE="approval", WORKER_ID="py-a"))
    approval_id = wait_line(proc, "WAITING").split()[1]
    proc.kill()
    proc.wait()
    run = hn.resume_run(run_id, restore="none")
    result: dict = {}
    t = threading.Thread(target=lambda: result.update(run.require_approval("deploy.production", {"version": "9"}, request_key="py-deploy", poll_interval=0.1)))
    t.start()
    time.sleep(0.3)
    with pytest.raises(ValidationError):
        hn.approve(approval_id, "alice")  # user ids are not credentials
    assert len(hn.list_approvals(run_id=run_id)) == 1  # the new worker reused the same request
    hn.approve(approval_id, control_plane["api_key"])  # the local approver
    t.join(timeout=10)
    assert result["approval_id"] == approval_id
    assert run.effect("deploy", {}, lambda p: "deployed", approval_id=approval_id) == "deployed"
    run.stop()


def test_failover_to_another_provider_restores_workspace(hn_factory):
    mock = MockAdapter()
    local = LocalAdapter(root=tempfile.mkdtemp(prefix="hennesey-py-fo-"))
    run = hn_factory(adapter=mock, failover_adapters=[mock, local]).start_run(lease=FAST)
    run.write_file("keep.txt", "portable")
    run.checkpoint("cp")
    mock.provider_down = True
    r = run.failover(reason="outage")
    assert r["to"]["provider"] == "local" and r["restored_from"]["label"] == "cp"
    assert run.read_text("keep.txt") == "portable"
    run.complete()


def test_heartbeat_in_flight_during_failover_does_not_mark_run_lost(hn_factory):
    # Found on a real E2B -> Sprites failover: a heartbeat for the OLD lease, still in flight when
    # failover switched to a new lease, came back LeaseLost and marked the healthy run lost.
    primary, backup = MockAdapter(), MockAdapter()
    run = hn_factory(adapter=primary, failover_adapters=[backup]).start_run(
        lease={"ttl_ms": 3000, "heartbeat_interval_ms": 100, "transfer_grace_period_ms": 4000})
    run.write_file("a.txt", "A")
    run.checkpoint("cp")
    real = run.http.request
    slow = {"on": False}

    def request(method, path, *a, **kw):
        if slow["on"] and path.endswith("/heartbeat"):
            time.sleep(0.4)  # the request for the old lease reaches the server after the failover
        return real(method, path, *a, **kw)

    run.http.request = request
    slow["on"] = True
    time.sleep(0.15)
    run.failover(reason="race test")
    slow["on"] = False
    time.sleep(0.8)
    assert run._lost is None
    assert run.read_text("a.txt") == "A"
    run.complete()


def test_task_queue_fan_out_fan_in_and_inbox_redelivery(hn_factory):
    hn = hn_factory()
    q = f"py-q-{time.time_ns()}"
    out = hn.fan_out(q, [{"payload": 1, "resources": [{"pattern": "src/**", "mode": "write"}]},
                         {"payload": 2, "resources": [{"pattern": "src/a.py", "mode": "write"}]},
                         {"payload": 3}])
    assert len(out["serialized"]) == 1
    hn.queue(q).work("py-worker", lambda t: t["payload"] * 10)
    hn.queue(q).work("py-worker", lambda t: t["payload"] * 10)
    assert hn.fan_in(q, out["group_id"], timeout=5) == [10, 20, 30]
    inbox = hn.inbox(f"py-agent-{time.time_ns()}")
    hn.inbox("sender").send(inbox.agent_id, {"hi": 1})
    assert len(inbox.receive(visibility_timeout_ms=200)) == 1
    assert inbox.receive() == []
    time.sleep(0.3)
    again = inbox.receive()
    assert again[0]["delivery_count"] == 2
    inbox.ack(again[0])
